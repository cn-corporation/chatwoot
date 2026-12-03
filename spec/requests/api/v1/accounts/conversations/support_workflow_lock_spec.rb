require 'rails_helper'

RSpec.describe 'Conversation support workflow lock', type: :request do
  let(:account) { create(:account) }
  let(:admin) { create(:user, account: account, role: :administrator) }
  let(:inbox) { create(:channel_api, account: account).inbox }
  let(:contact) { create(:contact, account: account) }
  let(:conversation) { create(:conversation, account: account, inbox: inbox, contact: contact, assignee: admin) }
  let(:headers) { admin.create_new_auth_token }

  lock_free_reads = ['attachments', 'inbox_assistant', 'messages', 'messages/recent', 'labels', 'participants', 'draft_messages',
                     'linked_source_channels']
  lock_free_reads << 'reporting_events' if ChatwootApp.enterprise?
  locked_requests = [
    [:get, ''], [:post, 'update_last_seen'], [:post, 'unread'], [:post, 'toggle_priority', { priority: 'high' }],
    [:post, 'custom_attributes', { custom_attributes: { tier: 'gold' } }], [:post, 'labels', { labels: ['vip'] }],
    [:patch, 'participants', { user_ids: [] }], [:patch, 'draft_messages', { draft_message: { message: 'hi' } }],
    [:delete, 'draft_messages'], [:post, 'messages', { content: 'hello' }]
  ]

  def conversation_path(action)
    ["/api/v1/accounts/#{account.id}/conversations/#{conversation.display_id}", action.presence].compact.join('/')
  end

  def executed_statements(&)
    statements = []
    subscriber = lambda do |*, payload|
      statements << payload[:sql] unless payload[:cached] || %w[SCHEMA TRANSACTION].include?(payload[:name])
    end
    ActiveSupport::Notifications.subscribed(subscriber, 'sql.active_record', &)
    statements
  end

  def start_retention_after_policy
    allow(ConversationPolicy).to receive(:new).and_wrap_original do |original, *args|
      policy = original.call(*args)
      allow(policy).to receive(:show?).and_wrap_original do |show|
        show.call.tap { Retention::EntryService.new(Conversation.find(conversation.id)).perform(started_by: admin) }
      end
      policy
    end
  end

  def conversation_lock_statements(statements)
    statements.grep(/\ASELECT "conversations"\.\* FROM "conversations" WHERE "conversations"\."id" = .* FOR UPDATE\z/)
  end

  before do
    create(:message, :with_attachment, account: account, inbox: inbox, conversation: conversation, sender: contact)
    headers
  end

  lock_free_reads.each do |action|
    it "reads #{action} without locking the conversation row" do
      statements = executed_statements { get conversation_path(action), headers: headers }

      expect(response).to have_http_status(:success)
      expect(statements.grep(/FOR UPDATE/)).to be_empty
    end
  end

  (lock_free_reads + ['']).each do |action|
    it "refuses GET #{action.presence || 'show'} when a retention session starts after the conversation passed the policy" do
      start_retention_after_policy

      get conversation_path(action), headers: headers

      expect(response).to have_http_status(:conflict)
      expect(response.parsed_body['error']).to eq(I18n.t('retention.errors.active'))
    end

    it "refuses GET #{action.presence || 'show'} when the client expects another workflow epoch" do
      get conversation_path(action), headers: headers.merge('X-Chatwoot-Workflow-Epoch' => (conversation.workflow_epoch + 1).to_s)

      expect(response).to have_http_status(:conflict)
      expect(response.parsed_body['error']).to eq(I18n.t('retention.errors.changed'))
    end
  end

  locked_requests.each do |verb, action, params|
    it "locks the conversation row for #{verb.upcase} #{action.presence || 'show'}" do
      statements = executed_statements { public_send(verb, conversation_path(action), params: params, headers: headers, as: :json) }

      expect(response).to have_http_status(:success)
      expect(conversation_lock_statements(statements)).not_to be_empty
    end
  end
end
