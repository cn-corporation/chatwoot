require 'rails_helper'
require 'rake'

RSpec.describe 'event_log:reset_after_restore' do # rubocop:disable RSpec/DescribeClass
  self.use_transactional_tests = false

  let(:task) { Rake::Task['event_log:reset_after_restore'] }
  let!(:account) { create(:account) }
  let!(:other_account) { create(:account) }
  let(:reader) { EventLog::Reader.new(account_id: account.id) }

  before(:all) do # rubocop:disable RSpec/BeforeAfterAll
    Rake::Task.define_task(:environment) unless Rake::Task.task_defined?(:environment)
    load Rails.root.join('lib/tasks/event_log.rake') unless Rake::Task.task_defined?('event_log:reset_after_restore')
  end

  before { EventLog::Pruner.reset! }

  after do
    task.reenable
    EventLog::Pruner.reset!
    ActiveRecord::Base.connection.execute(<<~SQL.squish)
      TRUNCATE accounts, audits, channel_web_widgets, companies, contact_inboxes, contacts, conversations,
               cw_events, cw_event_prune_marks, inboxes, messages, working_hours RESTART IDENTITY CASCADE
    SQL
  end

  def reset_event_log
    expect { task.invoke }.to output(/app \(web\) and Sidekiq must be stopped/).to_stdout
  end

  it 'empties the event log and marks every account as pruned through the reset transaction' do
    create(:conversation, account: account)

    reset_event_log

    marks = ActiveRecord::Base.connection.select_rows('SELECT account_id, txid, event_id FROM cw_event_prune_marks ORDER BY account_id')
    expect(CwEvent.count).to eq(0)
    expect(marks.map(&:first)).to eq([account.id, other_account.id])
    expect(marks.map { |mark| mark[2] }.uniq).to eq([EventLog::Cursor::BIGINT_MAX])
    expect(marks.map { |mark| mark[1] }.uniq.size).to eq(1)
  end

  it 'expires cursors taken before the reset, including the head of an account without events' do
    empty_head = EventLog::Reader.new(account_id: other_account.id).read(cursor: nil, limit: 1).cursor
    create(:conversation, account: account)
    head_before = reader.read(cursor: nil, limit: 1).cursor
    start = EventLog::Cursor.encode(txid: 0, id: 0)

    reset_event_log

    expect { reader.read(cursor: head_before, limit: 10) }.to raise_error(EventLog::Reader::Expired)
    expect { reader.read(cursor: start, limit: 10) }.to raise_error(EventLog::Reader::Expired)
    expect { EventLog::Reader.new(account_id: other_account.id).read(cursor: empty_head, limit: 10) }.to raise_error(EventLog::Reader::Expired)
  end

  it 'serves events written after the reset to a consumer that resyncs from the head' do
    create(:conversation, account: account)
    reset_event_log

    head = reader.read(cursor: nil, limit: 1).cursor
    conversation = create(:conversation, account: account)
    page = reader.read(cursor: head, limit: 10)

    expect(page.events.map { |event| event.values_at(:kind, :op, :record_id) }).to include(['conversation', 'I', conversation.id])
    expect(reader.read(cursor: page.cursor, limit: 10).events).to eq([])
  end
end
