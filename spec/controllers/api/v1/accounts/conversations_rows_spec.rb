require 'rails_helper'

RSpec.describe 'Conversation rows API', type: :request do
  let(:account) { create(:account) }
  let(:inbox) { create(:inbox, account: account) }
  let(:other_inbox) { create(:inbox, account: account) }
  let(:agent) { create(:user, account: account, role: :agent) }
  let(:rows_path) { "/api/v1/accounts/#{account.id}/conversations/rows" }
  let(:index_path) { "/api/v1/accounts/#{account.id}/conversations" }

  before { create(:inbox_member, user: agent, inbox: inbox) }

  def write_columns(conversation, **columns)
    conversation.update_columns(columns) # rubocop:disable Rails/SkipsModelValidations
    conversation
  end

  def conversation_in(target_inbox, status: 'open', team: nil)
    write_columns(create(:conversation, account: account, inbox: target_inbox), status: status, team_id: team&.id)
  end

  def lock_for_retention(conversation)
    session = RetentionSession.create!(account: account, conversation: conversation, started_by: agent)
    write_columns(conversation, active_retention_session_id: session.id)
  end

  def fetch_rows(user, ids)
    get rows_path, headers: user.create_new_auth_token, params: { ids: ids }
    response.parsed_body
  end

  def index_payload(user, params)
    get index_path, headers: user.create_new_auth_token, params: params
    response.parsed_body['data']['payload']
  end

  def listed_display_ids(user)
    tabs = %w[open pending snoozed stand_by].map { |status| { status: status, assignee_type: 'all' } } << { assignee_type: 'resolved' }
    tabs.flat_map { |tab| every_page(user, tab) }.uniq.sort
  end

  def every_page(user, params)
    (1..).lazy.map { |page| index_payload(user, params.merge(page: page)) }.take_while(&:present?).flat_map { |rows| rows.pluck('id') }.to_a
  end

  it 'rejects unauthenticated requests' do
    get rows_path, params: { ids: [1] }

    expect(response).to have_http_status(:unauthorized)
  end

  it 'returns rows from inboxes the agent belongs to and omits other inboxes' do
    visible = conversation_in(inbox)
    hidden = conversation_in(other_inbox)

    body = fetch_rows(agent, [visible.display_id, hidden.display_id])

    expect(response).to have_http_status(:ok)
    expect(body['payload'].pluck('id')).to eq([visible.display_id])
  end

  it 'renders a row exactly like the matching element of the conversation list' do
    team = create(:team, account: account)
    create(:team_member, team: team, user: agent)
    conversation = create(:conversation, account: account, inbox: inbox, assignee: agent)
    create(:message, conversation: conversation, account: account, inbox: inbox, content: 'hello')
    conversation.update_labels(%w[vip billing])
    write_columns(conversation, team_id: team.id, priority: Conversation.priorities[:high])

    index_row = index_payload(agent, status: 'all').find { |row| row['id'] == conversation.display_id }
    rows_body = fetch_rows(agent, [conversation.display_id])

    expect(index_row).to be_present
    expect(index_row['messages']).not_to be_empty
    expect(rows_body['payload'].size).to eq(1)
    expect(rows_body['payload'][0]).to eq(index_row)
  end

  it 'hides a retention-locked conversation exactly when the list hides it' do
    conversation = lock_for_retention(conversation_in(inbox))

    expect(index_payload(agent, status: 'all').pluck('id')).not_to include(conversation.display_id)
    expect(fetch_rows(agent, [conversation.display_id])).to eq('payload' => [])

    write_columns(conversation, active_retention_session_id: nil)

    expect(index_payload(agent, status: 'all').pluck('id')).to include(conversation.display_id)
    expect(fetch_rows(agent, [conversation.display_id])['payload'].pluck('id')).to eq([conversation.display_id])
  end

  it 'orders rows by last activity, newest first, breaking ties by recency of creation' do
    oldest, tied_first, tied_second = Array.new(3) { conversation_in(inbox) }
    write_columns(oldest, last_activity_at: 2.hours.ago)
    tie = 1.hour.ago
    [tied_first, tied_second].each { |conversation| write_columns(conversation, last_activity_at: tie) }

    body = fetch_rows(agent, [oldest, tied_first, tied_second].map(&:display_id))

    expect(body['payload'].pluck('id')).to eq([tied_second, tied_first, oldest].map(&:display_id))
  end

  it 'returns an empty payload when ids are missing or empty' do
    get rows_path, headers: agent.create_new_auth_token

    expect(response).to have_http_status(:ok)
    expect(response.parsed_body).to eq('payload' => [])
    expect(fetch_rows(agent, [])).to eq('payload' => [])
  end

  it 'silently omits unknown ids, including ids beyond the integer range' do
    conversation = conversation_in(inbox)

    body = fetch_rows(agent, [conversation.display_id, 999_999, 99_999_999_999])

    expect(response).to have_http_status(:ok)
    expect(body['payload'].pluck('id')).to eq([conversation.display_id])
  end

  it 'accepts up to 100 ids and rejects more' do
    fetch_rows(agent, (1..100).to_a)
    expect(response).to have_http_status(:ok)

    expect(fetch_rows(agent, (1..101).to_a)).to eq('error' => 'too_many_ids')
    expect(response).to have_http_status(:unprocessable_entity)
  end

  it 'rejects ids that are not integers' do
    %w[abc 1.5 -3 1x].each do |bad_id|
      expect(fetch_rows(agent, [1, bad_id])).to eq('error' => 'invalid_ids')
      expect(response).to have_http_status(:unprocessable_entity)
    end
  end

  it 'accepts a single id given as a scalar' do
    conversation = conversation_in(inbox)

    expect(fetch_rows(agent, conversation.display_id.to_s)['payload'].pluck('id')).to eq([conversation.display_id])
    expect(response).to have_http_status(:ok)
  end

  it 'rejects ids given as a hash' do
    conversation = conversation_in(inbox)

    expect(fetch_rows(agent, { 'first' => conversation.display_id.to_s })).to eq('error' => 'invalid_ids')
    expect(response).to have_http_status(:unprocessable_entity)
  end

  it 'ignores blank ids' do
    conversation = conversation_in(inbox)

    get "#{rows_path}?ids[]=&ids[]=#{conversation.display_id}&ids[]=%20", headers: agent.create_new_auth_token

    expect(response).to have_http_status(:ok)
    expect(response.parsed_body['payload'].pluck('id')).to eq([conversation.display_id])
    expect(fetch_rows(agent, ['', ' '])).to eq('payload' => [])
  end

  describe 'visibility equivalence with the conversation list tabs' do
    let(:team) { create(:team, account: account) }
    let(:other_team) { create(:team, account: account) }
    let(:team_agent) { create(:user, account: account, role: :agent) }
    let(:admin) { create(:user, account: account, role: :administrator) }
    let!(:fixture) do
      combos = %w[open pending snoozed stand_by resolved].product([team, other_team, nil], [inbox, other_inbox])
      combos.to_h do |status, conversation_team, conversation_inbox|
        [[status, conversation_team, conversation_inbox], conversation_in(conversation_inbox, status: status, team: conversation_team).display_id]
      end
    end
    let!(:locked_ids) do
      [lock_for_retention(conversation_in(inbox, team: team)), lock_for_retention(conversation_in(inbox, status: 'resolved'))].map(&:display_id)
    end
    let(:all_ids) { account.conversations.pluck(:display_id) }

    before do
      [team_agent, admin].each { |user| create(:inbox_member, user: user, inbox: inbox) }
      create(:team_member, team: team, user: team_agent)
    end

    it 'shows an agent in a team exactly the conversations the tabs list' do
      visible = fetch_rows(team_agent, all_ids)['payload'].pluck('id')

      expect(visible.sort).to eq(listed_display_ids(team_agent))
      expect(visible).to include(fixture[['open', team, inbox]], fixture[['resolved', other_team, inbox]], fixture[['resolved', nil, inbox]])
      expect(visible).not_to include(fixture[['open', other_team, inbox]], fixture[['stand_by', nil, inbox]], fixture[['open', team, other_inbox]])
      expect(visible).not_to include(*locked_ids)
    end

    it 'shows an agent without teams exactly the conversations the tabs list' do
      visible = fetch_rows(agent, all_ids)['payload'].pluck('id')

      expect(visible.sort).to eq(listed_display_ids(agent))
      expect(visible).to include(fixture[['pending', nil, inbox]], fixture[['resolved', team, inbox]])
      expect(visible).not_to include(fixture[['open', team, inbox]], fixture[['snoozed', other_team, inbox]], fixture[['open', nil, other_inbox]])
      expect(visible).not_to include(*locked_ids)
    end

    it 'shows an administrator exactly the conversations the tabs list' do
      visible = fetch_rows(admin, all_ids)['payload'].pluck('id')

      expect(visible.sort).to eq(listed_display_ids(admin))
      expect(visible).to include(fixture[['open', team, inbox]], fixture[['open', other_team, inbox]], fixture[['snoozed', nil, inbox]])
      expect(visible).not_to include(*locked_ids)
    end
  end
end
