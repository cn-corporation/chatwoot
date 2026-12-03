require 'rails_helper'

RSpec.describe Conversations::ListRowPreloader do
  let(:account) { create(:account) }
  let(:other_account) { create(:account) }
  let(:inbox) { create(:inbox, account: account) }
  let(:agent) { create(:user, account: account) }
  let(:last_seen) { Time.zone.parse('2026-11-30 10:00:00.123456') }

  before { Current.user = agent }
  after { Current.reset }

  def new_conversation(agent_last_seen_at:)
    conversation = create(:conversation, account: account, inbox: inbox)
    conversation.update_columns(agent_last_seen_at: agent_last_seen_at) # rubocop:disable Rails/SkipsModelValidations
    conversation
  end

  # Creates a message; +flag+ (:eligible or :bot_system) stores content_attributes.bot_system_message (false or true)
  # as a JSON object, the only storage the partial's SQL condition can read.
  def add_message(conversation, at:, type: :incoming, flag: nil, **attributes)
    sender = type == :incoming ? conversation.contact : agent
    message = create(:message, account: account, inbox: inbox, conversation: conversation, message_type: type, sender: sender,
                               created_at: at, **attributes)
    flags = { bot_system_message: flag == :bot_system }.to_json
    Message.where(id: message.id).update_all(['content_attributes = ?::json', flags]) if flag # rubocop:disable Rails/SkipsModelValidations
    message
  end

  # Object-typed content_attributes cannot be deserialized by the JSON store coder (TypeError), so Message#attributes
  # exposes content_attributes as its raw database text; every other attribute is read as usual.
  def read_content_attributes_raw
    allow_any_instance_of(Message).to receive(:attributes) do |message| # rubocop:disable RSpec/AnyInstance
      message.attribute_names.index_with do |name|
        name == 'content_attributes' ? message.read_attribute_before_type_cast(name) : message.read_attribute(name)
      end
    end
  end

  def per_row(conversation)
    own_messages = conversation.messages.where(account_id: conversation.account_id)
    last_message = own_messages.includes(attachments: { file_attachment: :blob }).last
    {
      messages: last_message ? [last_message.push_event_data] : [],
      unread_count: conversation.unread_incoming_messages.count,
      unread_count_full: conversation.unread_incoming_messages_count,
      last_non_activity_message: own_messages.non_activity_messages.where.not("content_attributes->>'bot_system_message' = 'true'")
                                             .first.try(:push_event_data)
    }
  end

  def preload(*conversations)
    described_class.new(Conversation.where(id: conversations.map(&:id))).call
  end

  def start_retention(conversation)
    Retention::EntryService.new(Conversation.find(conversation.id)).perform(started_by: agent)
  end

  # Ends the active retention session as Retention::Workflow#complete does (no active session, next workflow epoch), without the
  # snapshot upload and keeping agent_last_seen_at, so the incoming messages of the earlier epochs stay unread.
  def complete_retention(conversation, session)
    session.update_columns(completed_at: Time.current, completed_by_id: agent.id, snapshot_id: SecureRandom.uuid, snapshot_digest: 'digest') # rubocop:disable Rails/SkipsModelValidations
    current = Conversation.find(conversation.id)
    current.update_columns(active_retention_session_id: nil, workflow_epoch: current.workflow_epoch + 1, # rubocop:disable Rails/SkipsModelValidations
                           retention_archived_at: session.completed_at)
  end

  def expect_per_row_values(rows, *conversations)
    conversations.each do |conversation|
      expect(rows.fetch(conversation.id).to_json).to eq(per_row(Conversation.find(conversation.id)).to_json)
    end
  end

  it 'caps unread_count at 10 while unread_count_full keeps the full count' do
    conversation = new_conversation(agent_last_seen_at: nil)
    15.times { |minute| add_message(conversation, at: last_seen + minute.minutes) }

    rows = preload(conversation)

    expect(rows[conversation.id]).to include(unread_count: 10, unread_count_full: 15)
    expect_per_row_values(rows, conversation)
  end

  it 'counts only incoming messages created strictly after agent_last_seen_at' do
    conversation = new_conversation(agent_last_seen_at: last_seen)
    add_message(conversation, at: last_seen - 1.minute)
    add_message(conversation, at: last_seen)
    add_message(conversation, at: last_seen + Rational(1, 1_000_000))
    add_message(conversation, at: last_seen + 1.minute, type: :outgoing)
    add_message(conversation, at: last_seen + 2.minutes, type: :activity)

    rows = preload(conversation)

    expect(rows[conversation.id]).to include(unread_count: 1, unread_count_full: 1)
    expect_per_row_values(rows, conversation)
  end

  it 'ignores messages whose account differs from the conversation account' do
    read_content_attributes_raw
    conversation = new_conversation(agent_last_seen_at: last_seen)
    expected = add_message(conversation, at: last_seen + 1.minute, flag: :eligible)
    foreign = add_message(conversation, at: last_seen + 2.minutes, flag: :eligible)
    foreign.update_columns(account_id: other_account.id) # rubocop:disable Rails/SkipsModelValidations

    rows = preload(conversation)

    expect(rows[conversation.id]).to include(unread_count: 1, unread_count_full: 1)
    expect(rows[conversation.id][:last_non_activity_message][:id]).to eq(expected.id)
    expect_per_row_values(rows, conversation)
  end

  it 'picks the highest-id non-activity, non-bot-system message regardless of created_at' do
    read_content_attributes_raw
    conversation = new_conversation(agent_last_seen_at: last_seen)
    add_message(conversation, at: last_seen + 10.minutes, type: :outgoing, flag: :eligible)
    expected = add_message(conversation, at: last_seen + 5.minutes, flag: :eligible)
    add_message(conversation, at: last_seen + 11.minutes, type: :activity, flag: :eligible)
    add_message(conversation, at: last_seen + 12.minutes, type: :outgoing, flag: :bot_system)
    add_message(conversation, at: last_seen + 13.minutes, type: :outgoing)

    rows = preload(conversation)

    expect(rows[conversation.id][:last_non_activity_message][:id]).to eq(expected.id)
    expect_per_row_values(rows, conversation)
  end

  it 'returns no messages, zero counts and a nil message for conversations without eligible messages' do
    empty = new_conversation(agent_last_seen_at: nil)
    system_only = new_conversation(agent_last_seen_at: last_seen)
    add_message(system_only, at: last_seen - 1.minute, type: :activity)
    add_message(system_only, at: last_seen - 1.minute, type: :outgoing, flag: :bot_system)
    add_message(system_only, at: last_seen + 1.minute, type: :outgoing, content_attributes: { bot_system_message: false })

    rows = preload(empty, system_only)

    expect(rows[empty.id]).to eq(messages: [], unread_count: 0, unread_count_full: 0, last_non_activity_message: nil)
    expect(rows[system_only.id]).to include(unread_count: 0, unread_count_full: 0, last_non_activity_message: nil)
    expect(rows[system_only.id][:messages].pluck(:id)).to eq([system_only.messages.last.id])
    expect_per_row_values(rows, empty, system_only)
  end

  it 'serves the conversation unread methods from the batch once preloaded' do
    conversation = new_conversation(agent_last_seen_at: nil)
    3.times { |minute| add_message(conversation, at: last_seen + minute.minutes) }
    loaded = Conversation.where(id: conversation.id).to_a

    described_class.new(loaded).call

    queries = []
    counter = ->(*, payload) { queries << payload[:sql] unless payload[:cached] || payload[:name] == 'SCHEMA' }
    ActiveSupport::Notifications.subscribed(counter, 'sql.active_record') do
      expect([loaded.first.unread_incoming_messages.count, loaded.first.unread_incoming_messages_count]).to eq([3, 3])
    end
    expect(queries).to be_empty
  end

  it 'batches its own queries regardless of how many conversations it loads' do
    read_content_attributes_raw
    conversations = Array.new(6) do
      conversation = new_conversation(agent_last_seen_at: last_seen)
      add_message(conversation, at: last_seen + 1.minute, flag: :eligible)
      add_message(conversation, at: last_seen + 2.minutes, type: :outgoing, flag: :eligible)
      conversation
    end
    allow_any_instance_of(Message).to receive(:push_event_data).and_return({}) # rubocop:disable RSpec/AnyInstance
    query_count = lambda do |subset|
      relation = Conversation.where(id: subset.map(&:id)).to_a
      Current.user = User.find(agent.id)
      count = 0
      counter = ->(*, payload) { count += 1 unless payload[:cached] || %w[SCHEMA CACHE].include?(payload[:name]) }
      ActiveSupport::Notifications.subscribed(counter, 'sql.active_record') { described_class.new(relation).call }
      count
    end

    expect(query_count.call(conversations.first(2))).to eq(query_count.call(conversations))
  end

  it 'renders the latest message of the conversation account, with its attachments, as the per-row lookup does' do
    conversation = new_conversation(agent_last_seen_at: last_seen)
    add_message(conversation, at: last_seen + 1.minute)
    latest = add_message(conversation, at: last_seen + 2.minutes, type: :outgoing)
    attachment = latest.attachments.new(account: account, file_type: :image)
    attachment.file.attach(io: Rails.root.join('spec/assets/avatar.png').open, filename: 'avatar.png', content_type: 'image/png')
    attachment.save!
    add_message(conversation, at: last_seen + 3.minutes).update_columns(account_id: other_account.id) # rubocop:disable Rails/SkipsModelValidations

    rows = preload(conversation)

    expect(rows[conversation.id][:messages].map { |message| [message[:id], message[:attachments].size] }).to eq([[latest.id, 1]])
    expect_per_row_values(rows, conversation)
  end

  it 'renders a conversation deleted after the list loaded it as the per-row path renders the loaded instance' do
    read_content_attributes_raw
    deleted = new_conversation(agent_last_seen_at: last_seen)
    kept = new_conversation(agent_last_seen_at: last_seen)
    [deleted, kept].each do |conversation|
      add_message(conversation, at: last_seen + 1.minute, flag: :eligible)
      add_message(conversation, at: last_seen + 2.minutes, type: :outgoing)
    end
    loaded = Conversation.where(id: [deleted.id, kept.id]).to_a
    loaded_deleted = Conversation.find(deleted.id)
    Conversation.find(deleted.id).destroy!

    rows = described_class.new(loaded).call

    expect(Conversation.exists?(deleted.id)).to be(false)
    expect(rows.fetch(deleted.id)).to include(unread_count: 1, unread_count_full: 1)
    expect(rows.fetch(deleted.id).to_json).to eq(per_row(loaded_deleted).to_json)
    expect_per_row_values(rows, kept)
  end

  it 'counts unread messages with the agent_last_seen_at the conversation was loaded with' do
    conversation = new_conversation(agent_last_seen_at: last_seen)
    3.times { |minute| add_message(conversation, at: last_seen + (minute + 1).minutes) }
    loaded = Conversation.where(id: conversation.id).to_a
    rendered = per_row(Conversation.find(conversation.id))
    Conversation.find(conversation.id).update_columns(agent_last_seen_at: last_seen + 1.hour) # rubocop:disable Rails/SkipsModelValidations

    rows = described_class.new(loaded).call

    expect(rows.fetch(conversation.id)).to include(unread_count: 3, unread_count_full: 3)
    expect(rows.fetch(conversation.id).to_json).to eq(rendered.to_json)
  end

  it 'leaves out the messages of a retention session started after the conversation was loaded' do
    read_content_attributes_raw
    conversation = new_conversation(agent_last_seen_at: last_seen)
    add_message(conversation, at: last_seen + 1.minute, flag: :eligible)
    add_message(conversation, at: last_seen + 2.minutes, type: :outgoing)
    loaded = Conversation.where(id: conversation.id).to_a
    rendered = per_row(Conversation.find(conversation.id))
    start_retention(conversation)
    newer = add_message(Conversation.find(conversation.id), at: last_seen + 3.minutes, flag: :eligible)

    rows = described_class.new(loaded).call

    expect(newer.reload.workflow_epoch).to be > loaded.first.workflow_epoch
    expect(rows.fetch(conversation.id)).to include(unread_count: 1, unread_count_full: 1)
    expect(rows.fetch(conversation.id).to_json).to eq(rendered.to_json)
  end

  it 'renders the messages of every workflow epoch of a conversation that went through a retention session, as the per-row path does' do
    read_content_attributes_raw
    conversation = new_conversation(agent_last_seen_at: nil)
    add_message(conversation, at: last_seen + 1.minute, flag: :eligible)
    session = start_retention(conversation)
    in_session = add_message(Conversation.find(conversation.id), at: last_seen + 2.minutes, flag: :eligible)
    complete_retention(conversation, session)
    add_message(Conversation.find(conversation.id), at: last_seen + 3.minutes)
    add_message(Conversation.find(conversation.id), at: last_seen + 4.minutes, type: :outgoing)

    rows = preload(conversation)

    expect(Message.where(conversation_id: conversation.id).pluck(:workflow_epoch).uniq).to contain_exactly(0, 1, 2)
    expect(rows.fetch(conversation.id)).to include(unread_count: 3, unread_count_full: 3)
    expect(rows.fetch(conversation.id)[:last_non_activity_message][:id]).to eq(in_session.id)
    expect_per_row_values(rows, conversation)
  end

  context 'when the per-row query reads the messages through an index, as it does on production-sized tables' do
    # Steers the planner, for the rest of the example's transaction (opened by the data it created), to the ordered index scans
    # it picks on production-sized tables instead of the sequential scans and sorts it prefers on a handful of rows, planning
    # every execution of a prepared statement anew so plans cached by earlier examples do not apply.
    def read_messages_through_indexes
      settings = { enable_seqscan: 'off', enable_bitmapscan: 'off', enable_sort: 'off', plan_cache_mode: 'force_custom_plan' }
      settings.each { |setting, value| ActiveRecord::Base.connection.execute("SET LOCAL #{setting} = #{value}") }
    end

    it 'keeps the latest unread messages that tie on created_at, in the order the per-row query returns them' do
      conversation = new_conversation(agent_last_seen_at: nil)
      15.times { add_message(conversation, at: last_seen) }
      read_messages_through_indexes
      loaded = Conversation.where(id: conversation.id).to_a

      described_class.new(loaded).call

      per_row_ids = Conversation.find(conversation.id).unread_incoming_messages.map(&:id)
      expect(per_row_ids.size).to eq(10)
      expect(loaded.first.unread_incoming_messages.map(&:id)).to eq(per_row_ids)
    end
  end
end
