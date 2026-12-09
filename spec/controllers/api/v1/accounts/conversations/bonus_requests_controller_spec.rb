require 'rails_helper'

RSpec.describe 'Conversation bonus requests API', type: :request do
  let(:account) { create(:account) }
  let(:telegram_channel) { create(:channel_telegram, account: account) }
  let(:inbox) { telegram_channel.inbox }
  let(:contact) { create(:contact, account: account, name: '8011-4264') }
  let(:contact_inbox) { create(:contact_inbox, contact: contact, inbox: inbox, source_id: '123456789') }
  let(:conversation) { create(:conversation, account: account, inbox: inbox, contact: contact, contact_inbox: contact_inbox) }
  let(:agent) { create(:user, account: account, role: :agent, name: 'Anna') }
  let(:endpoint) { 'https://cms.example.test/api/v2/external/bonus-requests' }
  let(:cms_item) do
    {
      'id' => 42, 'player_id' => '8011-4264', 'telegram_id' => 123_456_789, 'status' => 'pending', 'comment' => 'weekend promo',
      'sent_by' => "Anna (Chatwoot ##{agent.id})", 'approved_amount' => nil, 'chip_task_status' => nil, 'resolved_by' => nil,
      'resolution_comment' => nil, 'created_at' => '2026-12-09T15:10:00', 'resolved_at' => nil,
      'ammo_id' => 99, 'last_error' => 'internal', 'chip_task_response' => { 'raw' => true }, 'other_transaction_id' => 7
    }
  end
  let(:request_key) { SecureRandom.uuid }
  let(:controller_class) { Api::V1::Accounts::Conversations::BonusRequestsController }
  let(:index_url) { "/api/v1/accounts/#{account.id}/conversations/#{conversation.display_id}/bonus_requests" }

  around do |example|
    with_modified_env(MONO_CMS_API_URL: 'https://cms.example.test', MONO_CMS_API_TOKEN: 'cms-secret-token') { example.run }
  end

  def json_response(body = {}, status: 200)
    { status: status, body: body.to_json, headers: { 'Content-Type' => 'application/json' } }
  end

  describe 'GET /api/v1/accounts/:account_id/conversations/:conversation_id/bonus_requests' do
    it 'rejects an unauthenticated request' do
      get index_url, as: :json

      expect(response).to have_http_status(:unauthorized)
    end

    it 'rejects an agent who has no access to the conversation' do
      get index_url, headers: agent.create_new_auth_token, as: :json

      expect(response).to have_http_status(:unauthorized)
    end

    context 'when the agent is a member of the inbox' do
      before { create(:inbox_member, inbox: inbox, user: agent) }

      it "lists the requests of the conversation's Telegram user with only the fields agents need" do
        stub = stub_request(:get, endpoint)
               .with(query: { telegram_id: '123456789', limit: '20' }, headers: { 'X-API-Token' => 'cms-secret-token' })
               .to_return(json_response({ items: [cms_item], total: 1 }))

        get index_url, headers: agent.create_new_auth_token, as: :json

        expect(response).to have_http_status(:success)
        expect(stub).to have_been_requested
        body = response.parsed_body
        expect(body['player_id']).to eq('8011-4264')
        expect(body['telegram_id']).to eq(123_456_789)
        expect(body['payload'].first.keys).to match_array(controller_class::ITEM_FIELDS)
        expect(response.body).not_to include('cms-secret-token')
      end

      it 'ignores filters sent by the browser' do
        stub = stub_request(:get, endpoint)
               .with(query: { telegram_id: '123456789', limit: '20' })
               .to_return(json_response({ items: [], total: 0 }))

        get index_url, params: { telegram_id: '1', player_id: '1111-1111' }, headers: agent.create_new_auth_token

        expect(stub).to have_been_requested
      end

      it 'refuses a conversation held by a retention session' do
        allow_any_instance_of(Conversation).to receive(:retention_active?).and_return(true) # rubocop:disable RSpec/AnyInstance

        get index_url, headers: agent.create_new_auth_token, as: :json

        expect(response).to have_http_status(:unauthorized)
        expect(a_request(:get, endpoint)).not_to have_been_made
      end

      it 'answers 503 with a code when the integration is not configured' do
        with_modified_env(MONO_CMS_API_TOKEN: nil) do
          get index_url, headers: agent.create_new_auth_token, as: :json
        end

        expect(response).to have_http_status(:service_unavailable)
        expect(response.parsed_body['code']).to eq('not_configured')
      end

      it 'answers 502 without the CMS body when the CMS refuses the token' do
        stub_request(:get, endpoint).with(query: hash_including({})).to_return(json_response({ detail: 'invalid api token' }, status: 401))

        get index_url, headers: agent.create_new_auth_token, as: :json

        expect(response).to have_http_status(:bad_gateway)
        expect(response.parsed_body).to eq('code' => 'cms_unavailable')
      end
    end
  end

  describe 'POST /api/v1/accounts/:account_id/conversations/:conversation_id/bonus_requests' do
    let(:params) { { player_id: '8011-4264', comment: '  weekend promo  ', request_key: request_key } }

    it 'rejects an agent who has no access to the conversation' do
      post index_url, params: params, headers: agent.create_new_auth_token, as: :json

      expect(response).to have_http_status(:unauthorized)
    end

    context 'when the agent is a member of the inbox' do
      before { create(:inbox_member, inbox: inbox, user: agent) }

      it 'sends the request with the sender, Telegram id and idempotency key set by the server' do
        expected_body = {
          player_id: '8011-4264', comment: 'weekend promo', sent_by: "Anna (Chatwoot ##{agent.id})",
          idempotency_key: "cw-#{account.id}-#{conversation.display_id}-#{agent.id}-#{request_key}", telegram_id: 123_456_789
        }
        stub = stub_request(:post, endpoint)
               .with(body: expected_body.to_json, headers: { 'X-API-Token' => 'cms-secret-token' })
               .to_return(json_response({ duplicate: false, item: cms_item }))

        post index_url,
             params: params.merge(sent_by: 'Someone else', telegram_id: 1, idempotency_key: 'forged'),
             headers: agent.create_new_auth_token, as: :json

        expect(response).to have_http_status(:success)
        expect(stub).to have_been_requested
        expect(response.parsed_body['duplicate']).to be(false)
        expect(response.parsed_body['payload'].keys).to match_array(controller_class::ITEM_FIELDS)
      end

      it "uses the contact's player id when the agent leaves it empty" do
        stub = stub_request(:post, endpoint)
               .with { |request| JSON.parse(request.body)['player_id'] == '8011-4264' }
               .to_return(json_response({ duplicate: false, item: cms_item }))

        post index_url, params: params.merge(player_id: ''), headers: agent.create_new_auth_token, as: :json

        expect(response).to have_http_status(:success)
        expect(stub).to have_been_requested
      end

      it 'passes a repeated request through as a duplicate' do
        stub_request(:post, endpoint).to_return(json_response({ duplicate: true, item: cms_item }))

        post index_url, params: params, headers: agent.create_new_auth_token, as: :json

        expect(response.parsed_body['duplicate']).to be(true)
      end

      it 'validates the player id, comment and request key before calling the CMS' do
        [
          [{ player_id: '0000-0000' }, 'invalid_player_id'],
          [{ player_id: '80114264' }, 'invalid_player_id'],
          [{ comment: '   ' }, 'invalid_comment'],
          [{ comment: 'x' * 2001 }, 'invalid_comment'],
          [{ request_key: 'short' }, 'invalid_request_key'],
          [{ request_key: "#{'a' * 20}/../x" }, 'invalid_request_key']
        ].each do |override, code|
          post index_url, params: params.merge(override), headers: agent.create_new_auth_token, as: :json

          expect(response).to have_http_status(:unprocessable_entity)
          expect(response.parsed_body['code']).to eq(code)
        end
        expect(a_request(:post, endpoint)).not_to have_been_made
      end

      it "returns the CMS's explanation on a validation error or an idempotency conflict" do
        stub_request(:post, endpoint)
          .to_return(json_response({ detail: 'idempotency_key уже использован' }, status: 409))

        post index_url, params: params, headers: agent.create_new_auth_token, as: :json

        expect(response).to have_http_status(:conflict)
        expect(response.parsed_body).to eq('code' => 'cms_rejected', 'error' => 'idempotency_key уже использован')
      end

      it 'answers 504 when the CMS does not answer in time' do
        stub_request(:post, endpoint).to_timeout

        post index_url, params: params, headers: agent.create_new_auth_token, as: :json

        expect(response).to have_http_status(:gateway_timeout)
        expect(response.parsed_body['code']).to eq('cms_timeout')
      end

      it 'limits how many requests one agent can send in a window' do
        stub_const("#{controller_class}::CREATE_LIMIT", 2)
        stub_request(:post, endpoint).to_return(json_response({ duplicate: false, item: cms_item }))

        3.times { post index_url, params: params, headers: agent.create_new_auth_token, as: :json }

        expect(response).to have_http_status(:too_many_requests)
        expect(response.parsed_body['code']).to eq('rate_limited')
        expect(a_request(:post, endpoint)).to have_been_made.twice
      end
    end
  end
end
