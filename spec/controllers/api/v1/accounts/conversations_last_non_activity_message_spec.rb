require 'rails_helper'

RSpec.describe 'Conversation list last_non_activity_message lookup', type: :request do
  let(:account) { create(:account) }
  let(:other_account) { create(:account) }
  let(:inbox) { create(:inbox, account: account) }
  let(:admin) { create(:user, account: account, role: :administrator) }
  let(:headers) { admin.create_new_auth_token }
  let(:index_path) { "/api/v1/accounts/#{account.id}/conversations" }
  let(:eligible) { '{"bot_system_message":"false"}' }
  let(:raw_updates) { [] }
  let!(:fixtures) { build_fixtures }

  before do
    create(:inbox_member, user: admin, inbox: inbox)
    read_content_attributes_raw
  end

  def add_message(conversation, raw: nil, type: :incoming, **attributes)
    message = create(:message, account: account, inbox: inbox, conversation: conversation, message_type: type, **attributes)
    raw_updates << [message, raw] if raw
    message
  end

  def store_raw(message, raw)
    assignment = raw == :sql_null ? 'content_attributes = NULL' : ['content_attributes = ?::json', raw]
    Message.where(id: message.id).update_all(assignment) # rubocop:disable Rails/SkipsModelValidations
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

  def objects_conversation
    conversation = create(:conversation, account: account, inbox: inbox)
    add_message(conversation, raw: eligible)
    expected = add_message(conversation, raw: '{"bot_system_message":false}', type: :outgoing)
    ['{"bot_system_message":"true"}', '{"bot_system_message":true}', '{"x":1}', '[1,2]', 'null', :sql_null,
     '"{\"bot_system_message\":false}"'].each { |raw| add_message(conversation, raw: raw) }
    add_message(conversation, raw: eligible, type: :activity)
    add_message(conversation, raw: eligible).update_columns(account_id: other_account.id) # rubocop:disable Rails/SkipsModelValidations
    [conversation, expected]
  end

  def id_order_conversation
    conversation = create(:conversation, account: account, inbox: inbox)
    add_message(conversation, raw: eligible, created_at: 1.minute.ago)
    expected = add_message(conversation, raw: eligible, created_at: 1.hour.ago)
    [conversation, expected]
  end

  def strings_only_conversation
    conversation = create(:conversation, account: account, inbox: inbox)
    add_message(conversation, content_attributes: { bot_system_message: false })
    add_message(conversation, type: :outgoing, content_attributes: { bot_system_message: true })
    add_message(conversation)
    [conversation, nil]
  end

  # Builds every conversation and message first and only then rewrites the raw content_attributes, because model
  # callbacks of later writes render existing messages and cannot read object-typed values.
  def build_fixtures
    fixtures = {
      objects: objects_conversation, id_order: id_order_conversation, strings_only: strings_only_conversation,
      empty: [create(:conversation, account: account, inbox: inbox), nil]
    }
    raw_updates.each { |message, raw| store_raw(message, raw) }
    fixtures
  end

  def legacy_last_non_activity_message_id(conversation)
    conversation.messages.where(account_id: conversation.account_id).non_activity_messages
                .where.not("content_attributes->>'bot_system_message' = 'true'").pick(:id)
  end

  def rendered_last_non_activity_message_ids
    get index_path, headers: headers, params: { status: 'all' }
    expect(response).to have_http_status(:ok)
    rows = response.parsed_body.dig('data', 'payload').index_by { |row| row['id'] }
    fixtures.transform_values { |(conversation, _)| rows.fetch(conversation.display_id)['last_non_activity_message']&.fetch('id') }
  end

  def expected_ids
    fixtures.transform_values { |(_, message)| message&.id }
  end

  it 'reproduces the previous predicate on the fixture' do
    expect(fixtures.transform_values { |(conversation, _)| legacy_last_non_activity_message_id(conversation) }).to eq(expected_ids)
    expect(expected_ids.values_at(:objects, :id_order)).to all(be_present)
  end

  it 'renders the previous last_non_activity_message on the per-row partial path' do
    allow(Conversations::ListRowPreloader).to receive(:new).and_return(instance_double(Conversations::ListRowPreloader, call: nil))

    expect(rendered_last_non_activity_message_ids).to eq(expected_ids)
  end

  it 'renders the previous last_non_activity_message on the preloaded path' do
    expect(rendered_last_non_activity_message_ids).to eq(expected_ids)
  end

  def lookup_plan
    lookups = []
    capture = ->(*, payload) { lookups << payload if payload[:sql].include?('bot_system_message') }
    ActiveSupport::Notifications.subscribed(capture, 'sql.active_record') { get index_path, headers: headers, params: { status: 'all' } }
    connection = ActiveRecord::Base.connection
    connection.execute('SET LOCAL enable_seqscan = off')
    connection.exec_query("EXPLAIN #{lookups.first[:sql]}", 'EXPLAIN', lookups.first[:binds]).rows.join("\n")
  end

  it 'lets the per-row lookup use the object-content partial index' do
    allow(Conversations::ListRowPreloader).to receive(:new).and_return(instance_double(Conversations::ListRowPreloader, call: nil))

    expect(lookup_plan).to match(/index_messages_on_conv_id_object_content\b/)
  end

  it 'lets the preloaded lookup use the object-content partial index' do
    expect(lookup_plan).to match(/index_messages_on_conv_id_object_content\b/)
  end
end
