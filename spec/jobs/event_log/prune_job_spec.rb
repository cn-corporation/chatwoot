require 'rails_helper'

RSpec.describe EventLog::PruneJob do
  it 'enqueues on the scheduled_jobs queue' do
    expect { described_class.perform_later }.to have_enqueued_job(described_class).on_queue('scheduled_jobs')
  end

  it 'runs the pruner' do
    allow(EventLog::Pruner).to receive(:call).and_return(3)

    described_class.perform_now

    expect(EventLog::Pruner).to have_received(:call).with(no_args)
  end

  it 'is scheduled every 5 minutes' do
    entry = YAML.load_file(Rails.root.join('config/schedule.yml')).fetch('event_log_prune_job')

    expect(entry).to eq('cron' => '*/5 * * * *', 'class' => described_class.name, 'queue' => 'scheduled_jobs')
  end

  context 'without transactional tests' do
    self.use_transactional_tests = false

    before { EventLog::Pruner.reset! }

    after do
      EventLog::Pruner.reset!
      ActiveRecord::Base.connection.execute('TRUNCATE cw_events, cw_event_prune_marks RESTART IDENTITY')
    end

    it 'deletes rows past the retention window' do
      CwEvent.create!(account_id: 1, kind: 'message', op: 'I', created_at: 73.hours.ago)
      kept = CwEvent.create!(account_id: 1, kind: 'message', op: 'I')

      described_class.perform_now

      expect(CwEvent.pluck(:id)).to eq([kept.id])
    end
  end
end
