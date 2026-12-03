require 'rails_helper'

RSpec.describe 'Conversation rows API with custom roles', type: :request do
  let(:account) { create(:account) }
  let(:inbox) { create(:inbox, account: account) }
  let(:other_inbox) { create(:inbox, account: account) }
  let(:team) { create(:team, account: account) }
  let(:agent) { create(:user, account: account, role: :agent) }
  let(:other_agent) { create(:user, account: account, role: :agent) }
  let(:rows_path) { "/api/v1/accounts/#{account.id}/conversations/rows" }
  let(:index_path) { "/api/v1/accounts/#{account.id}/conversations" }
  let!(:fixture) do
    combos = %w[open pending snoozed stand_by resolved].product([agent, other_agent, nil], [team, nil], [inbox, other_inbox])
    combos.to_h do |status, assignee, conversation_team, conversation_inbox|
      conversation = create(:conversation, account: account, inbox: conversation_inbox)
      conversation.update_columns(status: status, assignee_id: assignee&.id, team_id: conversation_team&.id) # rubocop:disable Rails/SkipsModelValidations
      [[status, assignee, conversation_team, conversation_inbox], conversation.display_id]
    end
  end

  before do
    create(:inbox_member, user: agent, inbox: inbox)
    create(:team_member, team: team, user: agent)
  end

  def assign_custom_role(permissions)
    custom_role = create(:custom_role, account: account, permissions: permissions)
    account.account_users.find_by(user: agent).update!(custom_role: custom_role)
  end

  def visible_rows
    get rows_path, headers: agent.create_new_auth_token, params: { ids: account.conversations.pluck(:display_id) }
    expect(response).to have_http_status(:ok)
    response.parsed_body['payload'].pluck('id')
  end

  def listed_display_ids
    tabs = %w[open pending snoozed stand_by].map { |status| { status: status, assignee_type: 'all' } } << { assignee_type: 'resolved' }
    tabs.flat_map { |tab| every_page(tab) }.uniq.sort
  end

  def every_page(params)
    (1..).lazy.map { |page| index_payload(params.merge(page: page)) }.take_while(&:present?).flat_map { |rows| rows.pluck('id') }.to_a
  end

  def index_payload(params)
    get index_path, headers: agent.create_new_auth_token, params: params
    response.parsed_body['data']['payload']
  end

  {
    'conversation_manage' => lambda do |fixture, _agent, team, inbox|
      [fixture[['open', nil, team, inbox]], fixture[['resolved', nil, nil, inbox]]]
    end,
    'conversation_unassigned_manage' => lambda do |fixture, agent, team, inbox|
      [fixture[['open', agent, team, inbox]], fixture[['pending', nil, team, inbox]]]
    end,
    'conversation_participating_manage' => lambda do |fixture, agent, team, inbox|
      [fixture[['open', agent, team, inbox]], fixture[['resolved', agent, nil, inbox]]]
    end
  }.each do |permission, sample|
    it "shows an agent with the #{permission} custom role exactly the conversations the tabs list" do
      assign_custom_role([permission])

      visible = visible_rows

      expect(visible).to include(*sample.call(fixture, agent, team, inbox))
      expect(visible).not_to include(fixture[['open', agent, team, other_inbox]], fixture[['open', agent, nil, inbox]])
      expect(visible.sort).to eq(listed_display_ids)
    end
  end

  it 'shows nothing to an agent whose custom role grants no conversation permission, as the tabs do' do
    assign_custom_role(['contact_manage'])

    expect(visible_rows).to eq([])
    expect(listed_display_ids).to eq([])
  end
end
