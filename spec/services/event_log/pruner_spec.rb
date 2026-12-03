require 'rails_helper'

RSpec.describe EventLog::Pruner do
  self.use_transactional_tests = false

  let(:now) { Time.current }
  let(:connection) { ActiveRecord::Base.connection }

  before { described_class.reset! }

  after do
    described_class.reset!
    connection.execute('TRUNCATE cw_events, cw_event_prune_marks RESTART IDENTITY CASCADE')
  end

  def log_event(account_id, created_at)
    CwEvent.create!(account_id: account_id, kind: 'message', op: 'I', created_at: created_at)
  end

  def prune_marks
    connection.select_rows('SELECT account_id, txid, event_id FROM cw_event_prune_marks ORDER BY account_id')
  end

  def advisory_locks
    connection.select_value(<<~SQL.squish)
      SELECT count(*) FROM pg_locks
      WHERE locktype = 'advisory' AND objid = 727001 AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
    SQL
  end

  def queries_during(&)
    sql = []
    callback = ->(*, payload) { sql << payload[:sql] unless payload[:name] == 'SCHEMA' }
    ActiveSupport::Notifications.subscribed(callback, 'sql.active_record', &)
    sql
  end

  it 'deletes only rows older than 72 hours' do
    log_event(1, now - 72.hours - 1.second)
    kept = [log_event(1, now - 72.hours + 1.minute), log_event(1, now)]

    expect(described_class.call(now: now)).to eq(1)
    expect(CwEvent.pluck(:id)).to match_array(kept.map(&:id))
  end

  it 'records the newest pruned position per account' do
    log_event(1, now - 80.hours)
    newest_one = log_event(1, now - 75.hours)
    only_two = log_event(2, now - 74.hours)
    log_event(2, now)

    described_class.call(now: now)
    expect(prune_marks).to eq([[1, newest_one.txid, newest_one.id], [2, only_two.txid, only_two.id]])
  end

  it 'only moves a prune mark forward' do
    log_event(3, now - 80.hours)
    ahead = log_event(5, now)
    connection.execute("INSERT INTO cw_event_prune_marks (account_id, txid, event_id, updated_at) VALUES (3, #{ahead.txid}, #{ahead.id}, now())")

    expect(described_class.call(now: now)).to eq(1)
    expect(prune_marks).to eq([[3, ahead.txid, ahead.id]])
  end

  it 'deletes in batches of 5 000 rows' do
    connection.execute(<<~SQL.squish)
      INSERT INTO cw_events (account_id, kind, op, created_at)
      SELECT 1, 'message', 'I', now() - interval '73 hours' FROM generate_series(1, 5001)
    SQL
    newest = CwEvent.order(:txid, :id).last

    deleted = nil
    deletes = queries_during { deleted = described_class.call(now: now) }.grep(/DELETE FROM cw_events/)
    expect([deleted, deletes.size, CwEvent.count]).to eq([5_001, 2, 0])
    expect(prune_marks).to eq([[1, newest.txid, newest.id]])
  end

  it 'deletes at most 10 batches per call and leaves the rest for later calls' do
    connection.execute(<<~SQL.squish)
      INSERT INTO cw_events (account_id, kind, op, created_at)
      SELECT 1, 'message', 'I', now() - interval '73 hours' FROM generate_series(1, 50001)
    SQL

    deleted = nil
    deletes = queries_during { deleted = described_class.call(now: now) }.grep(/DELETE FROM cw_events/)
    expect([deleted, deletes.size, CwEvent.count]).to eq([50_000, 10, 1])
    expect(described_class.call(now: now + 61.seconds)).to eq(1)
  end

  it 'runs at most once per 60 seconds in this process without touching the database' do
    log_event(1, now - 73.hours)
    expect(described_class.call(now: now)).to eq(1)

    log_event(1, now - 73.hours)
    throttled = nil
    expect(queries_during { throttled = described_class.call(now: now + 59.seconds) }).to eq([])
    expect(throttled).to eq(0)
    expect(described_class.call).to eq(0)
    expect(CwEvent.count).to eq(1)

    expect(described_class.call(now: now + 61.seconds)).to eq(1)
  end

  it 'returns 0 when another connection holds the prune lock' do
    log_event(1, now - 73.hours)
    locked = Queue.new
    release = Queue.new
    holder = Thread.new do
      ActiveRecord::Base.connection_pool.with_connection do |other|
        other.execute('SELECT pg_advisory_lock(727001)')
        locked << true
        release.pop(timeout: 5)
        other.execute('SELECT pg_advisory_unlock(727001)')
      end
    end
    locked.pop(timeout: 5)
    result = described_class.call(now: now)
    release << true
    holder.join

    expect(result).to eq(0)
    expect(CwEvent.count).to eq(1)
  end

  it 'releases the prune lock after running' do
    log_event(1, now - 73.hours)
    described_class.call(now: now)

    expect(advisory_locks).to eq(0)
  end

  it 'does not prune inside an open transaction' do
    log_event(1, now - 73.hours)
    result = ActiveRecord::Base.transaction { described_class.call(now: now) }

    expect([result, CwEvent.count, advisory_locks]).to eq([0, 1, 0])
  end

  it 're-raises a failed batch and releases the lock' do
    log_event(1, now - 73.hours)
    allow(described_class).to receive(:delete_batches).and_raise(ActiveRecord::StatementInvalid, 'batch failed')

    expect { described_class.call(now: now) }.to raise_error(ActiveRecord::StatementInvalid, 'batch failed')
    expect(advisory_locks).to eq(0)
  end

  it 'logs a failed unlock without masking the original error and drops the session lock' do
    log_event(1, now - 73.hours)
    allow(described_class).to receive(:delete_batches).and_raise(ActiveRecord::StatementInvalid, 'batch failed')
    allow(connection).to receive(:select_value).and_call_original
    allow(connection).to receive(:select_value).with(/pg_advisory_unlock/).and_raise(ActiveRecord::StatementInvalid, 'unlock failed')
    allow(Rails.logger).to receive(:error)

    expect { described_class.call(now: now) }.to raise_error(ActiveRecord::StatementInvalid, 'batch failed')
    expect(Rails.logger).to have_received(:error).with(/unlock failed/)
    expect(advisory_locks).to eq(0)
  end

  it 'replaces a prune mark from the future and never records rows from the future as a mark' do
    future = connection.select_value('SELECT pg_snapshot_xmax(pg_current_snapshot())::text::bigint') + 1_000_000
    connection.execute("INSERT INTO cw_event_prune_marks (account_id, txid, event_id, updated_at) VALUES (4, #{future}, 1, now())")
    pruned = log_event(4, now - 80.hours)
    CwEvent.create!(account_id: 4, kind: 'message', op: 'I', txid: future + 5, created_at: now - 75.hours)

    expect(described_class.call(now: now)).to eq(2)
    expect(prune_marks).to eq([[4, pruned.txid, pruned.id]])
  end
end
