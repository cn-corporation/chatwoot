require 'rails_helper'

RSpec.describe EventLog::Reader do
  self.use_transactional_tests = false

  let!(:account) { create(:account) }
  let!(:conversations) { create_list(:conversation, 2, account: account) }
  let!(:start_cursor) { described_class.new(account_id: account.id).read(cursor: nil, limit: 1).cursor }
  let(:reader) { described_class.new(account_id: account.id) }

  before { EventLog::Pruner.reset! }

  after do
    EventLog::Pruner.reset!
    ActiveRecord::Base.connection.execute(<<~SQL.squish)
      TRUNCATE accounts, audits, channel_web_widgets, companies, contact_inboxes, contacts, conversations,
               cw_events, cw_event_prune_marks, inboxes, messages, working_hours RESTART IDENTITY CASCADE
    SQL
  end

  def current_xmax
    ActiveRecord::Base.connection.select_value('SELECT pg_snapshot_xmax(pg_current_snapshot())::text::bigint')
  end

  def insert_prune_mark(txid, event_id)
    ActiveRecord::Base.connection.execute(
      "INSERT INTO cw_event_prune_marks (account_id, txid, event_id, updated_at) VALUES (#{account.id}, #{txid}, #{event_id}, now())"
    )
  end

  def log_event(**attributes)
    CwEvent.create!(account_id: account.id, kind: 'message', op: 'I', **attributes)
  end

  it 'never skips a row whose transaction commits after a later one' do
    inserted = Queue.new
    release = Queue.new
    slow = Thread.new do
      ActiveRecord::Base.connection_pool.with_connection do
        ActiveRecord::Base.transaction do
          inserted << create(:message, conversation: conversations.first, account: account).id
          release.pop(timeout: 5)
        end
      end
    end
    slow_id = inserted.pop(timeout: 5)
    fast_id = create(:message, conversation: conversations.last, account: account).id
    first = reader.read(cursor: start_cursor, limit: 100)
    release << true
    slow.join
    second = reader.read(cursor: first.cursor, limit: 100)

    expect(first.events.pluck(:record_id)).not_to include(fast_id)
    message_ids = (first.events + second.events).select { |event| event[:kind] == 'message' }.pluck(:record_id)
    expect(message_ids).to eq([slow_id, fast_id])
  end

  it 'reports the age of the oldest open transaction holding rows back' do
    started = Queue.new
    release = Queue.new
    blocker = Thread.new do
      ActiveRecord::Base.connection_pool.with_connection do |connection|
        connection.transaction do
          connection.execute('SELECT pg_current_xact_id()')
          started << true
          release.pop(timeout: 5)
        end
      end
    end
    started.pop(timeout: 5)
    held_back = log_event
    sleep 0.25
    page = reader.read(cursor: start_cursor, limit: 10)
    release << true
    blocker.join

    expect(page.events.pluck(:id)).not_to include(held_back.id)
    expect(page.oldest_open_tx_age_ms).to be >= 200
    expect(reader.read(cursor: page.cursor, limit: 10).events.pluck(:id)).to eq([held_back.id])
  end

  it 'is not held back by an open write transaction in another database' do
    config = ActiveRecord::Base.connection_db_config.configuration_hash
    other_db = PG.connect(host: config[:host], port: config[:port], user: config[:username], password: config[:password], dbname: 'postgres')
    other_db.exec('BEGIN')
    other_db.exec('SELECT pg_current_xact_id()')
    event = log_event

    page = reader.read(cursor: start_cursor, limit: 10)
    expect(page.events.pluck(:id)).to eq([event.id])
    expect(page.oldest_open_tx_age_ms).to eq(0)
  ensure
    other_db&.exec('ROLLBACK')
    other_db&.close
  end

  it 'reports zero lag when no other transaction is open' do
    expect(reader.read(cursor: start_cursor, limit: 10).oldest_open_tx_age_ms).to eq(0)
  end

  it 'pages with has_more' do
    ids = Array.new(3) { log_event.id }

    first = reader.read(cursor: start_cursor, limit: 2)
    expect(first.events.pluck(:id)).to eq(ids.first(2))
    expect(first.has_more).to be(true)

    second = reader.read(cursor: first.cursor, limit: 2)
    expect(second.events.pluck(:id)).to eq([ids.last])
    expect(second.has_more).to be(false)

    third = reader.read(cursor: second.cursor, limit: 2)
    expect([third.events, third.has_more, third.cursor]).to eq([[], false, second.cursor])
  end

  it 'exposes the event shape with the conversation display id and changed column names' do
    event = log_event(kind: 'conversation', op: 'U', record_id: 9, conversation_id: 77, conversation_display_id: 5, inbox_id: 4,
                      user_id: 3, changed_columns: %w[status assignee_id], created_at: Time.utc(2026, 12, 1, 10, 0, 0.123r))

    expect(reader.read(cursor: start_cursor, limit: 10).events).to eq(
      [{ id: event.id, kind: 'conversation', op: 'U', record_id: 9, conversation_id: 5, inbox_id: 4, user_id: 3,
         changed: %w[status assignee_id], at: '2026-12-01T10:00:00.123Z' }]
    )
  end

  it 'is scoped to the account' do
    own = log_event
    other = CwEvent.create!(account_id: account.id + 1000, kind: 'message', op: 'I')

    expect(reader.read(cursor: start_cursor, limit: 10).events.pluck(:id)).to eq([own.id])
    other_head = described_class.new(account_id: account.id + 1000).read(cursor: nil, limit: 10).cursor
    expect(EventLog::Cursor.decode(other_head)).to eq([other.txid, other.id])
    expect(EventLog::Cursor.decode(reader.read(cursor: nil, limit: 10).cursor)).to eq([own.txid, own.id])
  end

  it 'returns head with no events when cursor is nil' do
    log_event
    newest = log_event

    page = reader.read(cursor: nil, limit: 10)
    expect([page.events, page.has_more]).to eq([[], false])
    expect(EventLog::Cursor.decode(page.cursor)).to eq([newest.txid, newest.id])
    expect(EventLog::Cursor.decode(described_class.new(account_id: account.id + 1000).read(cursor: nil, limit: 10).cursor)).to eq([0, 0])
  end

  it 'holds back the head while an older transaction is still open' do
    inserted = Queue.new
    release = Queue.new
    open_tx = Thread.new do
      ActiveRecord::Base.connection_pool.with_connection do
        ActiveRecord::Base.transaction do
          inserted << log_event.id
          release.pop(timeout: 5)
        end
      end
    end
    inserted.pop(timeout: 5)
    committed = log_event
    head = reader.read(cursor: nil, limit: 10).cursor
    release << true
    open_tx.join

    expect(EventLog::Cursor.decode(head)).to eq(EventLog::Cursor.decode(start_cursor))
    expect(reader.read(cursor: head, limit: 10).events.pluck(:id)).to include(committed.id)
  end

  it 'raises Expired for a cursor older than pruned rows' do
    pruned = log_event(created_at: 73.hours.ago)
    kept = log_event
    expect(EventLog::Pruner.call).to eq(1)

    expect { reader.read(cursor: start_cursor, limit: 10) }.to raise_error(described_class::Expired)
    at_mark = EventLog::Cursor.encode(txid: pruned.txid, id: pruned.id)
    expect(reader.read(cursor: at_mark, limit: 10).events.pluck(:id)).to eq([kept.id])
  end

  it 'starts from the prune mark when every row of the account was pruned' do
    pruned = CwEvent.create!(account_id: account.id + 1000, kind: 'message', op: 'I', created_at: 73.hours.ago)
    expect(EventLog::Pruner.call).to eq(1)
    other_reader = described_class.new(account_id: account.id + 1000)

    head = other_reader.read(cursor: nil, limit: 10).cursor
    expect(EventLog::Cursor.decode(head)).to eq([pruned.txid, pruned.id])
    expect(other_reader.read(cursor: head, limit: 10).events).to eq([])
  end

  it 'splits the rows of one transaction across pages without losing or repeating any' do
    ids = CwEvent.transaction { Array.new(3) { log_event.id } }

    first = reader.read(cursor: start_cursor, limit: 2)
    second = reader.read(cursor: first.cursor, limit: 2)
    expect([first.events.pluck(:id), first.has_more]).to eq([ids.first(2), true])
    expect([second.events.pluck(:id), second.has_more]).to eq([[ids.last], false])
  end

  it 'raises Expired for a cursor from the future' do
    future = EventLog::Cursor.encode(txid: current_xmax + 1_000_000, id: 1)

    expect { reader.read(cursor: future, limit: 10) }.to raise_error(described_class::Expired)
  end

  it 'ignores a prune mark from the future' do
    insert_prune_mark(current_xmax + 1_000_000, 1)
    event = log_event

    expect(reader.read(cursor: start_cursor, limit: 10).events.pluck(:id)).to eq([event.id])
    expect(EventLog::Cursor.decode(reader.read(cursor: nil, limit: 10).cursor)).to eq([event.txid, event.id])
  end

  it 'keeps the head below the visibility bound when a prune mark is at or above it' do
    started = Queue.new
    release = Queue.new
    holder = Thread.new do
      ActiveRecord::Base.connection_pool.with_connection do |connection|
        connection.transaction do
          connection.execute('SELECT pg_current_xact_id()')
          started << true
          release.pop(timeout: 5)
        end
      end
    end
    started.pop(timeout: 5)
    committed = log_event
    insert_prune_mark(committed.txid, committed.id)
    head = reader.read(cursor: nil, limit: 10).cursor
    release << true
    holder.join

    expect(EventLog::Cursor.decode(head)).to eq(EventLog::Cursor.decode(start_cursor))
    expect(EventLog::Cursor.decode(reader.read(cursor: nil, limit: 10).cursor)).to eq([committed.txid, committed.id])
  end

  it 'raises Cursor::Invalid for a malformed cursor' do
    expect { reader.read(cursor: 'garbage', limit: 10) }.to raise_error(EventLog::Cursor::Invalid)
  end
end
