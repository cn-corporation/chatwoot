require 'rails_helper'

RSpec.describe 'Conversation client summary API', type: :request do
  let(:account) { create(:account) }
  let(:inbox) { create(:channel_telegram, account: account).inbox }
  let(:contact) { create(:contact, account: account, name: '8011-4264') }
  let(:contact_inbox) { create(:contact_inbox, contact: contact, inbox: inbox, source_id: '123456789') }
  let(:conversation) { create(:conversation, account: account, inbox: inbox, contact: contact, contact_inbox: contact_inbox) }
  let(:agent) { create(:user, account: account, role: :agent) }
  let(:endpoint) { %r{\Ahttps://crm\.example\.test/api/v2/crm/support/client-summary/} }
  let(:first_deposit) { { 'at' => '2025-02-25T12:00:00+02:00', 'amount' => 1000, 'currency' => 'UAH', 'usd' => 24.12 } }
  let(:url) { "/api/v1/accounts/#{account.id}/conversations/#{conversation.display_id}/client_summary" }

  around do |example|
    with_modified_env(MONO_CRM_API_URL: 'https://crm.example.test', MONO_CRM_LOOKUP_SECRET: 'crm-lookup-secret') { example.run }
  end

  it 'rejects an unauthenticated request and an agent without access to the conversation' do
    get url, as: :json
    expect(response).to have_http_status(:unauthorized)

    get url, headers: agent.create_new_auth_token, as: :json
    expect(response).to have_http_status(:unauthorized)
    expect(a_request(:get, endpoint)).not_to have_been_made
  end

  context 'when the agent is a member of the inbox' do
    before { create(:inbox_member, inbox: inbox, user: agent) }

    it "returns the summary of the conversation's Telegram user and ignores ids sent by the browser" do
      stub = stub_request(:get, 'https://crm.example.test/api/v2/crm/support/client-summary/123456789')
             .with(query: { account_id: account.id.to_s, inbox_id: inbox.id.to_s }, headers: { 'x-mono-crm-secret' => 'crm-lookup-secret' })
             .to_return(status: 200, body: { club_id: '100001', inviter_id: '1111-2222', first_deposit: first_deposit }.to_json,
                        headers: { 'Content-Type' => 'application/json' })

      get url, params: { telegram_id: '1', inbox_id: '999' }, headers: agent.create_new_auth_token

      expect(response).to have_http_status(:success)
      expect(response.parsed_body).to eq('inviter_id' => '1111-2222', 'first_deposit' => first_deposit)
      expect(stub).to have_been_requested
    end

    it 'does not ask mono-crm about a conversation without a Telegram user' do
      contact_inbox.update_column(:source_id, 'web-visitor') # rubocop:disable Rails/SkipsModelValidations

      get url, headers: agent.create_new_auth_token, as: :json

      expect(response.parsed_body).to eq('inviter_id' => nil, 'first_deposit' => nil)
      expect(a_request(:get, endpoint)).not_to have_been_made
    end

    it 'does not trust the Telegram id among the editable contact attributes of another channel' do
      web_inbox = create(:inbox, account: account)
      create(:inbox_member, inbox: web_inbox, user: agent)
      contact.update!(additional_attributes: { 'social_telegram_user_id' => '987654321' })
      web_conversation = create(:conversation, account: account, inbox: web_inbox, contact: contact)

      get "/api/v1/accounts/#{account.id}/conversations/#{web_conversation.display_id}/client_summary",
          headers: agent.create_new_auth_token, as: :json

      expect(response.parsed_body).to eq('inviter_id' => nil, 'first_deposit' => nil)
      expect(a_request(:get, endpoint)).not_to have_been_made
    end

    it 'answers 502 when mono-crm fails' do
      stub_request(:get, endpoint).to_return(status: 503, body: '{}', headers: { 'Content-Type' => 'application/json' })

      get url, headers: agent.create_new_auth_token, as: :json

      expect(response).to have_http_status(:bad_gateway)
      expect(response.body).not_to include('crm-lookup-secret')
    end

    it 'answers 503 and calls nothing on an instance without mono-crm, such as ocean' do
      with_modified_env(MONO_CRM_API_URL: nil, MONO_CRM_LOOKUP_SECRET: nil) do
        get url, headers: agent.create_new_auth_token, as: :json
      end

      expect(response).to have_http_status(:service_unavailable)
      expect(a_request(:get, endpoint)).not_to have_been_made
    end
  end
end
