require 'rails_helper'

RSpec.describe EventLog::Installation do
  let(:connection) { ActiveRecord::Base.connection }
  let(:now) { Time.current }

  before { described_class.reset! }
  after { described_class.reset! }

  it 'lists exactly the triggers the migrations create, on their tables' do
    created = Rails.root.glob('db/migrate/*.rb').flat_map do |file|
      File.read(file).scan(/create_trigger\('(cw_events_\w+)'.*?\.on\('(\w+)'\)/m)
    end

    expect(created.to_h).to eq(described_class::TRIGGERS)
    expect(created.size).to eq(described_class::TRIGGERS.size)
  end

  it 'lists exactly the cw_events triggers installed by the schema' do
    installed = connection.select_rows(<<~SQL.squish)
      SELECT t.tgname, c.relname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE t.tgname LIKE 'cw\\_events\\_%'
    SQL

    expect(installed.to_h).to eq(described_class::TRIGGERS)
  end

  it 'is complete when every trigger is enabled and the prune marks table exists' do
    expect(described_class.complete?(now: now)).to be(true)
  end

  it 'is incomplete when a trigger is disabled' do
    connection.execute('ALTER TABLE contacts DISABLE TRIGGER cw_events_contacts_tr')

    expect(described_class.complete?(now: now)).to be(false)
  end

  it 'is incomplete when a trigger is missing' do
    connection.execute('DROP TRIGGER cw_events_agent_tokens_tr ON access_tokens')

    expect(described_class.complete?(now: now)).to be(false)
  end

  it 'is incomplete without the prune marks table' do
    connection.execute('DROP TABLE cw_event_prune_marks')

    expect(described_class.complete?(now: now)).to be(false)
  end

  it 'caches the answer for 60 seconds per process' do
    expect(described_class.complete?(now: now)).to be(true)
    connection.execute('ALTER TABLE messages DISABLE TRIGGER cw_events_messages_tr')

    expect(described_class.complete?(now: now + 59.seconds)).to be(true)
    expect(described_class.complete?(now: now + 60.seconds)).to be(false)
  end
end
