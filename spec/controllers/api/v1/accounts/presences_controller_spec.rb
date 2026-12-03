require 'rails_helper'

RSpec.describe 'Api::V1::Accounts::Presences', type: :request do
  let(:account) { create(:account) }
  let(:agent) { create(:user, account: account, role: :agent) }
  let(:administrator) { create(:user, account: account, role: :administrator) }
  let(:other_account_agent) { create(:user, account: create(:account), role: :agent) }
  let(:url) { "/api/v1/accounts/#{account.id}/presence" }

  def token_headers(user)
    { 'api_access_token' => user.access_token.token }
  end

  before { Redis::Alfred.delete(OnlineStatusTracker.presence_key(account.id, 'User')) }

  describe 'POST /api/v1/accounts/{account.id}/presence' do
    context 'when unauthenticated' do
      it 'returns unauthorized' do
        post url

        expect(response).to have_http_status(:unauthorized)
      end
    end

    context 'when the token belongs to another account' do
      it 'returns unauthorized and records no presence' do
        post url, headers: token_headers(other_account_agent)

        expect(response).to have_http_status(:unauthorized)
        expect(OnlineStatusTracker.get_presence(account.id, 'User', other_account_agent.id)).to be_falsey
      end
    end

    context 'when the token belongs to an agent bot' do
      it 'returns unauthorized' do
        bot = create(:agent_bot, account: account)

        post url, headers: { 'api_access_token' => bot.access_token.token }

        expect(response).to have_http_status(:unauthorized)
      end
    end

    context 'when an agent posts with an api access token' do
      it 'returns no content and marks the agent present' do
        expect(OnlineStatusTracker.get_presence(account.id, 'User', agent.id)).to be_falsey

        post url, headers: token_headers(agent)

        expect(response).to have_http_status(:no_content)
        expect(response.body).to be_empty
        expect(OnlineStatusTracker.get_presence(account.id, 'User', agent.id)).to be_truthy
      end

      it 'does not broadcast or change availability' do
        allow(ActionCable.server).to receive(:broadcast)

        post url, headers: token_headers(agent)

        expect(ActionCable.server).not_to have_received(:broadcast)
        expect(agent.account_users.find_by(account_id: account.id).reload.availability).to eq('online')
      end
    end

    context 'when an administrator posts' do
      it 'marks the administrator present' do
        post url, headers: token_headers(administrator)

        expect(response).to have_http_status(:no_content)
        expect(OnlineStatusTracker.get_presence(account.id, 'User', administrator.id)).to be_truthy
      end
    end

    context 'with round robin auto assignment' do
      let(:inbox) { create(:inbox, account: account, enable_auto_assignment: true) }
      let(:conversation) { create(:conversation, account: account, inbox: inbox) }
      let(:service) { AutoAssignment::AgentAssignmentService.new(conversation: conversation, allowed_agent_ids: [agent.id]) }

      before do
        create(:inbox_member, inbox: inbox, user: agent)
        agent.account_users.find_by(account_id: account.id).update!(availability: :online)
        OnlineStatusTracker.set_status(account.id, agent.id, 'online')
      end

      it 'makes the agent assignable only after the presence ping' do
        expect(service.find_assignee).to be_nil

        post url, headers: token_headers(agent)

        expect(service.find_assignee).to eq(agent)
      end
    end
  end

  describe 'GET /api/v1/accounts/{account.id}/presence' do
    context 'when unauthenticated' do
      it 'returns unauthorized' do
        get url

        expect(response).to have_http_status(:unauthorized)
      end
    end

    context 'when the token belongs to another account' do
      it 'returns unauthorized' do
        get url, headers: token_headers(other_account_agent)

        expect(response).to have_http_status(:unauthorized)
      end
    end

    context 'when the token belongs to an agent bot' do
      it 'returns unauthorized' do
        bot = create(:agent_bot, account: account)

        get url, headers: { 'api_access_token' => bot.access_token.token }

        expect(response).to have_http_status(:unauthorized)
      end
    end

    context 'when an agent requests it' do
      it 'returns the available users and the presence duration' do
        OnlineStatusTracker.update_presence(account.id, 'User', agent.id)
        OnlineStatusTracker.set_status(account.id, agent.id, 'online')

        get url, headers: token_headers(agent)

        expect(response).to have_http_status(:ok)
        body = response.parsed_body
        expect(body['users']).to eq(agent.id.to_s => 'online')
        expect(body['presence_duration_s']).to eq(20)
        expect(body['presence_duration_s']).to eq(OnlineStatusTracker::PRESENCE_DURATION.to_i)
      end
    end
  end
end
