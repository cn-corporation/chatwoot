require 'rails_helper'

RSpec.describe 'Platform Account Agents API', type: :request do
  let!(:account) { create(:account) }
  let(:platform_app) { create(:platform_app) }
  let(:headers) { { api_access_token: platform_app.access_token.token } }
  let(:path) { "/platform/api/v1/accounts/#{account.id}/agents" }

  def json
    response.parsed_body
  end

  context 'when the request is not authenticated' do
    it 'returns unauthorized without a token' do
      get path

      expect(response).to have_http_status(:unauthorized)
      expect(json).to eq('error' => 'Invalid access_token')
    end

    it 'returns unauthorized for an invalid token' do
      get path, headers: { api_access_token: 'invalid' }

      expect(response).to have_http_status(:unauthorized)
    end

    it 'returns unauthorized when the token does not belong to a platform app' do
      user = create(:user)

      get path, headers: { api_access_token: user.access_token.token }

      expect(response).to have_http_status(:unauthorized)
    end
  end

  context 'when the platform app has no permission on the account' do
    it 'returns unauthorized' do
      get path, headers: headers

      expect(response).to have_http_status(:unauthorized)
      expect(json).to eq('error' => 'Non permissible resource')
    end
  end

  context 'when the platform app is permissible on the account' do
    let!(:agent) do
      create(:user, name: 'Linked Agent', display_name: 'Linky', account: account, role: :agent,
                    custom_attributes: { 'pokerdot_operator_id' => 'abc' })
    end
    let!(:admin) { create(:user, name: 'Plain Admin', account: account, role: :administrator) }

    before do
      agent.account_users.find_by(account: account).update!(availability: :busy)
      create(:platform_app_permissible, platform_app: platform_app, permissible: account)
    end

    it 'lists every account user with the exact keys ordered by user id' do
      get path, headers: headers

      expect(response).to have_http_status(:ok)
      expect(response.headers['Cache-Control']).to include('no-store')
      expect(json.pluck('id')).to eq([agent.id, admin.id].sort)
      expect(json).to all(satisfy { |item| item.keys.sort == %w[availability custom_attributes display_name email id name role super_admin] })
    end

    it 'returns role, availability and custom attributes of an agent' do
      get path, headers: headers

      item = json.find { |entry| entry['id'] == agent.id }
      expect(item).to eq(
        'id' => agent.id, 'name' => 'Linked Agent', 'display_name' => 'Linky', 'email' => agent.email,
        'role' => 'agent', 'super_admin' => false, 'availability' => 'busy', 'custom_attributes' => { 'pokerdot_operator_id' => 'abc' }
      )
    end

    it 'returns administrator role and empty custom attributes' do
      get path, headers: headers

      item = json.find { |entry| entry['id'] == admin.id }
      expect(item).to include('role' => 'administrator', 'availability' => 'online', 'custom_attributes' => {})
    end

    it 'flags a SuperAdmin member' do
      super_admin = create(:super_admin)
      create(:account_user, account: account, user: super_admin, role: :administrator)

      get path, headers: headers

      expect(json.find { |entry| entry['id'] == super_admin.id }).to include('super_admin' => true)
      expect(json.find { |entry| entry['id'] == admin.id }).to include('super_admin' => false)
    end

    it 'does not return agents of another account' do
      other = create(:user, account: create(:account))

      get path, headers: headers

      expect(json.pluck('id')).not_to include(other.id)
    end

    it 'does not expose any token' do
      get path, headers: headers

      expect(response.body).not_to include(agent.access_token.token)
      expect(response.body).not_to include('pubsub_token')
    end

    it 'does not run a query per agent' do
      create_list(:user, 3, account: account)
      queries = []
      callback = ->(*, payload) { queries << payload[:sql] if payload[:sql].include?('FROM "users"') }

      ActiveSupport::Notifications.subscribed(callback, 'sql.active_record') { get path, headers: headers }

      expect(queries.size).to eq(1)
    end

    it 'returns not found for an unknown account' do
      get '/platform/api/v1/accounts/0/agents', headers: headers

      expect(response).to have_http_status(:not_found)
    end
  end
end
