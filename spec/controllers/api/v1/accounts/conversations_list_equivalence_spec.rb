require 'rails_helper'

RSpec.describe 'Conversation list rows preloading', type: :request do
  let(:account) { create(:account) }
  let(:other_account) { create(:account) }
  let(:inbox) { create(:inbox, account: account) }
  let(:admin) { create(:user, account: account, role: :administrator) }
  let(:agent) { create(:user, account: account, role: :agent) }
  let(:agent_bot) { create(:agent_bot, account: account) }
  let(:base_time) { Time.zone.parse('2026-11-30 10:00:00.123456') }
  let(:headers) { admin.create_new_auth_token }
  let(:index_path) { "/api/v1/accounts/#{account.id}/conversations" }
  let(:filter_path) { "/api/v1/accounts/#{account.id}/conversations/filter" }
  let(:rows_path) { "/api/v1/accounts/#{account.id}/conversations/rows" }
  let(:filter_payload) { { payload: [{ attribute_key: 'status', filter_operator: 'equal_to', values: ['open'] }] } }
  let(:object_flags) { false }

  before { create(:inbox_member, user: admin, inbox: inbox) }

  def new_conversation
    create(:conversation, account: account, inbox: inbox)
  end

  # Creates a message; +flag+ (:eligible or :bot_system) sets content_attributes.bot_system_message to false or true,
  # stored as a JSON object when +object_flags+ is on (the only storage the partial's SQL condition can read).
  def add_message(conversation, at:, type: :incoming, flag: nil, **attributes)
    attributes[:sender] ||= type == :incoming ? conversation.contact : agent
    attributes[:content_attributes] = { bot_system_message: flag == :bot_system } if flag
    message = create(:message, account: account, inbox: inbox, conversation: conversation, message_type: type, created_at: at, **attributes)
    store_flag_as_object(message, flag) if flag && object_flags
    message
  end

  def store_flag_as_object(message, flag)
    flags = { bot_system_message: flag == :bot_system }.to_json
    Message.where(id: message.id).update_all(['content_attributes = ?::json', flags]) # rubocop:disable Rails/SkipsModelValidations
  end

  # Object-typed content_attributes cannot be deserialized by the JSON store coder (TypeError), so with +object_flags+
  # Message#attributes exposes content_attributes as its raw database text; every other attribute is read as usual.
  def read_content_attributes_raw
    allow_any_instance_of(Message).to receive(:attributes) do |message| # rubocop:disable RSpec/AnyInstance
      message.attribute_names.index_with do |name|
        name == 'content_attributes' ? message.read_attribute_before_type_cast(name) : message.read_attribute(name)
      end
    end
  end

  def settle(conversation, last_activity_at:, **columns)
    conversation.update_columns(status: Conversation.statuses[:open], last_activity_at: last_activity_at, **columns) # rubocop:disable Rails/SkipsModelValidations
    conversation
  end

  def unread_zero_conversation
    conversation = new_conversation
    add_message(conversation, at: base_time - 2.hours, flag: :eligible)
    add_message(conversation, at: base_time - 90.minutes, type: :outgoing, flag: :eligible)
    settle(conversation, last_activity_at: base_time - 80.minutes, agent_last_seen_at: base_time - 1.hour,
                         assignee_id: agent.id, assignee_last_seen_at: base_time - 1.hour)
  end

  def unread_three_conversation
    conversation = new_conversation
    add_boundary_messages(conversation)
    add_mixed_messages(conversation)
    foreign = add_message(conversation, at: base_time + 7.minutes, flag: :eligible)
    foreign.update_columns(account_id: other_account.id) # rubocop:disable Rails/SkipsModelValidations
    settle(conversation, last_activity_at: base_time - 70.minutes, agent_last_seen_at: base_time,
                         assignee_id: agent.id, assignee_last_seen_at: base_time - 1.minute)
  end

  def add_boundary_messages(conversation)
    add_message(conversation, at: base_time - 1.hour)
    add_message(conversation, at: base_time, flag: :eligible)
    add_message(conversation, at: base_time + Rational(1, 1_000_000), flag: :eligible)
    add_message(conversation, at: base_time + 1.minute)
  end

  def add_mixed_messages(conversation)
    add_message(conversation, at: base_time + 2.minutes, type: :outgoing, flag: :eligible)
    add_message(conversation, at: base_time + 3.minutes, type: :outgoing, private: true, flag: :eligible)
    add_message(conversation, at: base_time + 4.minutes, type: :activity, flag: :eligible)
    add_message(conversation, at: base_time + 5.minutes, flag: :bot_system)
    add_message(conversation, at: base_time + 6.minutes, type: :outgoing, sender: agent_bot, flag: :bot_system)
  end

  def unread_fifteen_conversation
    conversation = new_conversation
    15.times { |minute| add_message(conversation, at: base_time + minute.minutes, flag: (:eligible if minute.even?)) }
    add_message(conversation, at: base_time + 20.minutes, type: :outgoing)
    settle(conversation, last_activity_at: base_time - 60.minutes, agent_last_seen_at: nil)
  end

  def system_only_conversation
    conversation = new_conversation
    add_message(conversation, at: base_time + 1.minute, type: :activity)
    add_message(conversation, at: base_time + 2.minutes, flag: :bot_system)
    add_message(conversation, at: base_time + 3.minutes, type: :outgoing, sender: agent_bot, flag: :bot_system)
    settle(conversation, last_activity_at: base_time - 50.minutes, agent_last_seen_at: base_time)
  end

  def id_order_conversation
    conversation = new_conversation
    add_message(conversation, at: base_time + 10.minutes, type: :outgoing, flag: :eligible)
    add_message(conversation, at: base_time + 5.minutes, flag: :eligible)
    add_message(conversation, at: base_time + 8.minutes, flag: :eligible).update_columns(message_type: Message.message_types[:activity]) # rubocop:disable Rails/SkipsModelValidations
    settle(conversation, last_activity_at: base_time - 40.minutes, agent_last_seen_at: base_time + 6.minutes)
  end

  def missing_key_conversation
    conversation = new_conversation
    add_message(conversation, at: base_time + 1.minute)
    add_message(conversation, at: base_time + 2.minutes, type: :outgoing)
    settle(conversation, last_activity_at: base_time - 30.minutes, agent_last_seen_at: base_time)
  end

  def empty_conversation
    settle(new_conversation, last_activity_at: base_time - 20.minutes, agent_last_seen_at: nil)
  end

  def attachment_conversation
    conversation = new_conversation
    add_message(conversation, at: base_time + 1.minute)
    add_message(conversation, at: base_time + 2.minutes, type: :outgoing, sender: agent_bot, flag: :eligible)
    message = create(:message, :with_attachment, account: account, inbox: inbox, conversation: conversation, message_type: :outgoing,
                                                 sender: agent, created_at: base_time + 3.minutes)
    store_flag_as_object(message, :eligible) if object_flags
    settle(conversation, last_activity_at: base_time - 10.minutes, agent_last_seen_at: base_time)
  end

  def build_fixtures
    {
      zero: unread_zero_conversation, three: unread_three_conversation, fifteen: unread_fifteen_conversation,
      system_only: system_only_conversation, id_order: id_order_conversation, missing_key: missing_key_conversation,
      empty: empty_conversation, attachment: attachment_conversation
    }
  end

  def disable_preloader
    allow(Conversations::ListRowPreloader).to receive(:new).and_return(instance_double(Conversations::ListRowPreloader, call: nil))
  end

  def enable_preloader
    allow(Conversations::ListRowPreloader).to receive(:new).and_call_original
  end

  def bodies
    disable_preloader
    yield
    disabled = response.body
    expect(response).to have_http_status(:ok)
    enable_preloader
    yield
    expect(response).to have_http_status(:ok)
    expect(Conversations::ListRowPreloader).to have_received(:new).twice
    [disabled, response.body]
  end

  def payload_rows(body, key = nil)
    parsed = JSON.parse(body)
    (key ? parsed.dig(key, 'payload') : parsed['payload']).index_by { |row| row['id'] }
  end

  # The statements of the block that query one conversation's messages, as the partial's per-row fallback does for every row.
  def per_row_message_queries(&)
    statements = []
    collector = ->(*, payload) { statements << payload[:sql] unless payload[:cached] || payload[:name] == 'SCHEMA' }
    ActiveSupport::Notifications.subscribed(collector, 'sql.active_record', &)
    statements.grep(/FROM "messages" WHERE "messages"\."conversation_id" = \$1/)
  end

  shared_examples 'byte-identical list rendering' do
    it 'renders the same index body with and without the preloader' do
      disabled, enabled = bodies { get index_path, headers: headers, params: { status: 'all' } }

      expect(payload_rows(enabled, 'data').keys).to match_array(fixtures.values.map(&:display_id))
      expect(enabled).to eq(disabled)
    end

    it 'renders the same filter body with and without the preloader' do
      disabled, enabled = bodies { post filter_path, headers: headers, params: filter_payload, as: :json }

      expect(payload_rows(enabled).keys).to match_array(fixtures.values.map(&:display_id))
      expect(enabled).to eq(disabled)
    end

    it 'renders the same rows body with and without the preloader' do
      ids = fixtures.values.map(&:display_id)
      disabled, enabled = bodies { get rows_path, headers: headers, params: { ids: ids } }

      expect(payload_rows(enabled).keys).to match_array(ids)
      expect(enabled).to eq(disabled)
    end
  end

  def enabled_index_rows
    _, enabled = bodies { get index_path, headers: headers, params: { status: 'all' } }
    rows = payload_rows(enabled, 'data')
    fixtures.transform_values { |conversation| rows.fetch(conversation.display_id) }
  end

  context 'with content_attributes written through the model' do
    let(:fixtures) { build_fixtures }

    before { fixtures }

    it_behaves_like 'byte-identical list rendering'

    it 'renders capped and boundary unread counts, and a null last_non_activity_message for every row' do
      rows = enabled_index_rows

      expect(rows.transform_values { |row| row.values_at('unread_count', 'unread_count_full') }).to include(
        zero: [0, 0], three: [3, 3], fifteen: [10, 15], id_order: [0, 0], empty: [0, 0]
      )
      expect(rows.values.pluck('last_non_activity_message')).to all(be_nil)
    end
  end

  context 'with bot_system_message flags stored as JSON objects' do
    let(:object_flags) { true }
    let(:fixtures) { build_fixtures }

    before do
      read_content_attributes_raw
      fixtures
    end

    it_behaves_like 'byte-identical list rendering'

    it 'selects the highest-id eligible message of the conversation account, or null' do
      rows = enabled_index_rows
      last = rows.transform_values { |row| row['last_non_activity_message'] }

      expect(last[:three]).to include('private' => true, 'message_type' => Message.message_types[:outgoing])
      expect(last[:three]['conversation']).to include('unread_count' => 3, 'unread_count_full' => 3)
      expect(last[:id_order]).to include('message_type' => Message.message_types[:incoming])
      expect(last[:fifteen]['conversation']).to include('unread_count' => 10, 'unread_count_full' => 15)
      expect(last[:attachment]['attachments'].size).to eq(1)
      expect(last[:zero]['sender']).to include('type' => 'user')
      expect(last.values_at(:system_only, :missing_key, :empty)).to all(be_nil)
    end
  end

  describe 'wiring of the batch-loaded rows into the views' do
    let!(:display_ids) do
      Array.new(25) do |index|
        conversation = new_conversation
        add_message(conversation, at: base_time + 1.minute)
        add_message(conversation, at: base_time + 2.minutes)
        add_message(conversation, at: base_time + 3.minutes, type: :outgoing, flag: :eligible)
        settle(conversation, last_activity_at: base_time - index.minutes, agent_last_seen_at: base_time).display_id
      end
    end

    {
      'index' => -> { get index_path, headers: headers, params: { status: 'all' } },
      'filter' => -> { post filter_path, headers: headers, params: filter_payload, as: :json },
      'rows' => -> { get rows_path, headers: headers, params: { ids: display_ids } }
    }.each do |view, request|
      it "renders the #{view} rows without querying any conversation's messages per row" do
        disable_preloader
        unwired = per_row_message_queries { instance_exec(&request) }
        enable_preloader
        wired = per_row_message_queries { instance_exec(&request) }

        expect(response).to have_http_status(:ok)
        expect(payload_rows(response.body, ('data' if view == 'index')).size).to eq(25)
        expect(unwired.size).to be >= 25 * 3
        expect(wired).to be_empty
      end
    end

    it 'filters without loading every message of the listed conversations' do
      statements = []
      collector = ->(*, payload) { statements << payload[:sql] unless payload[:cached] || payload[:name] == 'SCHEMA' }
      ActiveSupport::Notifications.subscribed(collector, 'sql.active_record') do
        post filter_path, headers: headers, params: filter_payload, as: :json
      end

      expect(response).to have_http_status(:ok)
      expect(statements.grep(/FROM "messages" WHERE "messages"\."conversation_id" IN /)).to be_empty
    end
  end
end
