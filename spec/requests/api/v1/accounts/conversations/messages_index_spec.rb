require 'rails_helper'

RSpec.describe 'Conversation messages index', type: :request do
  let(:account) { create(:account) }
  let(:admin) { create(:user, account: account, role: :administrator) }
  let(:inbox) { create(:channel_api, account: account).inbox }
  let(:contact) { create(:contact, :with_avatar, account: account) }
  let(:conversation) { create(:conversation, account: account, inbox: inbox, contact: contact, assignee: admin) }
  let(:headers) { admin.create_new_auth_token }

  def get_messages(target = conversation)
    get api_v1_account_conversation_messages_url(account_id: account.id, conversation_id: target.display_id), headers: headers
  end

  def executed_statements(&)
    statements = []
    subscriber = lambda do |*, payload|
      statements << payload[:sql] unless payload[:cached] || %w[SCHEMA TRANSACTION].include?(payload[:name])
    end
    ActiveSupport::Notifications.subscribed(subscriber, 'sql.active_record', &)
    statements
  end

  def conversation_with_page(agents:, attachments:)
    target = create(:conversation, account: account, inbox: inbox, contact: contact, assignee: admin)
    20.times do |index|
      message = build(:message, account: account, inbox: inbox, conversation: target, message_type: :outgoing,
                                sender: agents[index % agents.size], content: "message #{index}")
      if index < attachments
        attachment = message.attachments.new(account_id: account.id, file_type: :image)
        attachment.file.attach(io: Rails.root.join('spec/assets/avatar.png').open, filename: 'avatar.png', content_type: 'image/png')
      end
      message.save!
    end
    target
  end

  def start_retention
    Retention::EntryService.new(Conversation.find(conversation.id)).perform(started_by: admin)
  end

  def add_messages(target, label, **attributes)
    2.times do |index|
      create(:message, account: account, inbox: target.inbox, conversation: Conversation.find(target.id), sender: target.contact,
                       content: "#{label} #{index}", **attributes)
    end
  end

  # Closes the active retention session with the columns Retention::Workflow#complete writes, without the snapshot upload.
  def complete_retention(target, session)
    session.update_columns(completed_at: Time.current, completed_by_id: admin.id, snapshot_id: SecureRandom.uuid, snapshot_digest: 'digest') # rubocop:disable Rails/SkipsModelValidations
    archived = Conversation.find(target.id)
    archived.update_columns(active_retention_session_id: nil, workflow_epoch: archived.workflow_epoch + 1, # rubocop:disable Rails/SkipsModelValidations
                            retention_archived_at: session.completed_at)
  end

  # Gives the conversation two messages in each workflow epoch: 0 (support), 1 (a retention session) and 2 (support after the
  # session ended).
  def pass_through_retention(target)
    add_messages(target, 'support')
    session = Retention::EntryService.new(Conversation.find(target.id)).perform(started_by: admin)
    add_messages(target, 'retention')
    complete_retention(target, session)
    add_messages(target, 'after retention', message_type: :outgoing, sender: admin)
  end

  def message_ids(target, visible_to_contact: false)
    scope = Message.where(conversation_id: target.id)
    scope = scope.where(private: false).where.not(message_type: :activity) if visible_to_contact
    expect(scope.pluck(:workflow_epoch).uniq).to contain_exactly(0, 1, 2)
    scope.reorder(:created_at, :id).pluck(:id)
  end

  it 'issues the same statements for a page whatever its number of attachments and agents' do
    agents = Array.new(3) { create(:user, account: account, role: :agent) }
    light = conversation_with_page(agents: agents.first(1), attachments: 1)
    heavy = conversation_with_page(agents: agents, attachments: 20)
    get_messages(light)

    light_statements = executed_statements { get_messages(light) }
    heavy_statements = executed_statements { get_messages(heavy) }

    expect(response.parsed_body['payload'].pluck('attachments').compact.size).to eq(20)
    expect(heavy_statements.size).to eq(light_statements.size)
  end

  it 'leaves out messages of a retention session started after the conversation was loaded' do
    earlier = create(:message, account: account, inbox: inbox, conversation: conversation, sender: contact, content: 'support')
    newer = nil
    allow(MessageFinder).to receive(:new).and_wrap_original do |original, *args|
      start_retention
      newer = create(:message, account: account, inbox: inbox, conversation: Conversation.find(conversation.id), sender: contact,
                               content: 'retention reply')
      original.call(*args)
    end

    get_messages

    expect(response).to have_http_status(:success)
    expect(newer.workflow_epoch).to be > conversation.workflow_epoch
    ids = response.parsed_body['payload'].pluck('id')
    expect(ids).to include(earlier.id)
    expect(ids).not_to include(newer.id)
  end

  it 'refuses the index when a retention session starts after the conversation passed the policy' do
    allow(ConversationPolicy).to receive(:new).and_wrap_original do |original, *args|
      policy = original.call(*args)
      allow(policy).to receive(:show?).and_wrap_original do |show|
        show.call.tap { start_retention }
      end
      policy
    end

    get_messages

    expect(response).to have_http_status(:conflict)
  end

  it 'reads the index without locking the conversation row while requests that change the conversation still lock it' do
    ids = { account_id: account.id, conversation_id: conversation.display_id }
    headers
    index_statements = executed_statements { get_messages }
    recent_statements = executed_statements { get recent_api_v1_account_conversation_messages_url(**ids), headers: headers }
    last_seen_statements = executed_statements do
      post update_last_seen_api_v1_account_conversation_url(account_id: account.id, id: conversation.display_id), headers: headers
    end

    expect(index_statements.grep(/FOR UPDATE/)).to be_empty
    expect(recent_statements.grep(/FOR UPDATE/)).to be_empty
    expect(last_seen_statements.grep(/FOR UPDATE/).size).to eq(1)
  end

  it 'returns every message of a conversation that went through a retention session' do
    pass_through_retention(conversation)
    ids = message_ids(conversation)

    get_messages
    expect(response.parsed_body['payload'].pluck('id')).to eq(ids)

    get api_v1_account_conversation_messages_url(account_id: account.id, conversation_id: conversation.display_id),
        params: { after: ids.first }, headers: headers
    expect(response.parsed_body['payload'].pluck('id')).to eq(ids.drop(1))
  end

  it 'returns every contact-visible message of a widget conversation that went through a retention session' do
    widget = create(:channel_widget, account: account)
    contact_inbox = create(:contact_inbox, contact: contact, inbox: widget.inbox)
    target = create(:conversation, account: account, inbox: widget.inbox, contact: contact, contact_inbox: contact_inbox)
    pass_through_retention(target)
    ids = message_ids(target, visible_to_contact: true)
    token = Widget::TokenService.new(payload: { source_id: contact_inbox.source_id, inbox_id: widget.inbox.id }).generate_token

    get api_v1_widget_messages_url, params: { website_token: widget.website_token }, headers: { 'X-Auth-Token' => token }, as: :json
    expect(response.parsed_body['payload'].pluck('id')).to eq(ids)

    get api_v1_widget_messages_url, params: { website_token: widget.website_token, after: ids.first },
                                    headers: { 'X-Auth-Token' => token }, as: :json
    expect(response.parsed_body['payload'].pluck('id')).to eq(ids.drop(1))
  end
end
