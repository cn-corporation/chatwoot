require 'rails_helper'

# Renders every conversation list endpoint twice on the same data and requires byte-identical bodies: once through the
# production code path (commit af76e0302c: its list partial and the views it renders, frozen under +legacy_views+, every row
# queried on its own, no Conversations::ListRowPreloader, the filter preloading every message of the listed conversations) and
# once through the current code.
RSpec.describe 'Conversation list snapshot against the production code path', type: :request do
  let_it_be(:account) { create(:account) }
  let_it_be(:now) { Time.current.change(usec: 654_321) }
  let_it_be(:inboxes) do
    api_channel = create(:channel_api, account: account, additional_attributes: { 'agent_reply_time_window' => '24' })
    { widget: create(:inbox, account: account), api: api_channel.inbox }
  end
  let_it_be(:teams) { Array.new(2) { |index| create(:team, account: account, name: "line #{index}") } }
  let_it_be(:people) { build_people }
  let_it_be(:conversations) { fixture_table.transform_values { |(spec, script)| build_conversation(spec, script) } }
  let(:legacy_views) { Rails.root.join('spec/fixtures/files/conversation_list_af76e0302c').to_s }

  before do
    allow(ENV).to receive(:fetch).and_call_original
    allow(ENV).to receive(:fetch).with('CONVERSATION_RESULTS_PER_PAGE', '25').and_return('4')
    allow(Conversation).to receive(:default_per_page).and_return(4)
    conversations.values.first(5).each { |conversation| OnlineStatusTracker.update_presence(account.id, 'Contact', conversation.contact_id) }
    people.values_at(:admin, :agent).each { |user| OnlineStatusTracker.update_presence(account.id, 'User', user.id) }
    OnlineStatusTracker.set_status(account.id, people[:admin].id, 'online')
  end

  def attach_avatar(record)
    record.avatar.attach(io: Rails.root.join('spec/assets/avatar.png').open, filename: 'avatar.png', content_type: 'image/png')
  end

  def build_people
    people = { admin: create(:user, account: account, role: :administrator, name: 'Admin', display_name: 'Boss'),
               agent: create(:user, account: account, role: :agent, name: 'Agent', custom_attributes: { 'shift' => 'night' }),
               quiet: create(:user, account: account, role: :agent, name: 'Quiet'),
               team_agent: create(:user, account: account, role: :agent, name: 'Team agent'),
               role_agent: create(:user, account: account, role: :agent, name: 'Role agent'),
               bot: create(:agent_bot, :with_avatar, account: account) }
    configure_people(people)
    people
  end

  def configure_people(people)
    people.values_at(:admin, :agent, :team_agent, :role_agent).product(inboxes.values)
          .each { |user, inbox| create(:inbox_member, user: user, inbox: inbox) }
    people.values_at(:admin, :agent).each { |user| attach_avatar(user) }
    people.values_at(:admin, :team_agent).each { |user| create(:team_member, team: teams.first, user: user) }
    configure_account_users(people)
  end

  def configure_account_users(people)
    account.account_users.find_by(user: people[:agent]).update!(auto_offline: false, availability: :busy)
    role = create(:custom_role, account: account, permissions: ['conversation_unassigned_manage'])
    account.account_users.find_by(user: people[:role_agent]).update!(custom_role: role)
  end

  def chat(minutes_ago, count)
    Array.new(count) { |index| [index.even? ? :incoming : :outgoing, minutes_ago - (index * 7)] }
  end

  # Conversation fixtures by name: [final state, messages]. Times are minutes before +now+ (+seen+ defaults to an hour, nil
  # meaning never seen); people, teams and inboxes are referenced by key. Each message is [type, minutes before now, options].
  def fixture_table
    {
      open_mine: [{ status: :open, assignee: :admin, team: 0, priority: 2, labels: 'vip, deposit', seen: 180, activity: 5, waiting: 20 },
                  chat(240, 6) << [:incoming, 10, { attachments: %i[image file] }]],
      open_api_recent: [{ status: :open, inbox: :api, assignee: :agent, team: 1, seen: nil, activity: 15, waiting: 120 },
                        Array.new(13) { |index| [:incoming, 180 - (index * 4)] }],
      open_api_stale: [{ status: :open, inbox: :api, avatar: false, seen: 4320, activity: 2880, priority: 0 },
                       [[:incoming, 3000], [:outgoing, 2940, { sender: :bot, attachments: [:image] }]]],
      open_bot: [{ status: :open, bot: true, team: 0, activity: 25, seen: 1440, first_reply: 1440 },
                 [[:incoming, 26], [:outgoing, 25, { sender: :bot, private: true }]]],
      open_empty: [{ status: :open, assignee: :quiet, activity: 30, seen: nil }, []],
      pending: [{ status: :pending, activity: 40, seen: nil }, chat(60, 2)],
      pending_team: [{ status: :pending, team: 0, activity: 41 }, chat(120, 3)],
      snoozed: [{ status: :snoozed, snoozed_until: -1440, assignee: :agent, activity: 50 }, []],
      stand_by: [{ status: :stand_by, team: 1, activity: 55 }, chat(180, 4)],
      stand_by_mine: [{ status: :stand_by, assignee: :admin, activity: 56, waiting: 60 }, []]
    }.merge(resolved_fixtures)
  end

  def resolved_fixtures
    Array.new(6) do |index|
      closing = [[:outgoing, (60 * (index + 1)) + 2, { attachments: index == 2 ? [:image] : [] }]]
      closing << [:activity, 60 * (index + 1)] unless index == 4
      [:"resolved_#{index}", [resolved_spec(index), chat(60 * (index + 9), 3 + index) + closing]]
    end.to_h
  end

  def resolved_spec(index)
    { status: :resolved, resolution_reason: index % 3, priority: [nil, 3, 1][index % 3], assignee: [nil, :agent, :quiet][index % 3],
      team: [nil, 0][index % 2], seen: (120 + (index * 60) if index.odd?), activity: 60 * (index + 1), labels: ('kyc' if index.even?),
      custom_attributes: { 'topic' => 'bonus', 'resolved_at' => now.iso8601, 'close_topics' => %w[bonus kyc] }, resolved: index * 7 % 5 * 60 }
  end

  def ago(minutes)
    now - minutes.minutes if minutes
  end

  def columns_for(spec)
    { status: spec[:status], assignee_id: people[spec[:assignee]]&.id, assignee_agent_bot_id: (people[:bot].id if spec[:bot]),
      team_id: (teams[spec[:team]].id if spec[:team]), priority: spec[:priority], cached_label_list: spec[:labels],
      resolution_reason: spec[:resolution_reason], custom_attributes: spec.fetch(:custom_attributes, { 'topic' => 'deposits' }) }
      .merge(time_columns_for(spec))
  end

  def time_columns_for(spec)
    { agent_last_seen_at: ago(spec.fetch(:seen, 60)), assignee_last_seen_at: ago(spec[:seen]), last_activity_at: ago(spec[:activity]),
      waiting_since: ago(spec[:waiting]), first_reply_created_at: ago(spec[:first_reply]), snoozed_until: ago(spec[:snoozed_until]) }
  end

  def add_message(conversation, type, minutes, options = {})
    attributes = options.except(:sender, :attachments)
    sender = options[:sender] ? people[options[:sender]] : { incoming: conversation.contact, outgoing: people[:agent], activity: nil }.fetch(type)
    message = build(:message, account: account, inbox: conversation.inbox, conversation: conversation, message_type: type, sender: sender,
                              created_at: ago(minutes), content: "#{type} #{minutes} minutes ago", **attributes)
    options.fetch(:attachments, []).each do |file_type|
      attachment = message.attachments.new(account_id: account.id, file_type: file_type)
      attachment.file.attach(io: Rails.root.join('spec/assets/avatar.png').open, filename: "#{file_type}.png", content_type: 'image/png')
    end
    message.save!
  end

  # Writes the conversation's messages, then settles it into its final state with update_columns (message callbacks change it).
  def build_conversation(spec, script)
    contact = create(:contact, account: account, name: "Contact #{spec[:status]}", phone_number: "+1555#{rand(10**7)}",
                               additional_attributes: { 'city' => 'Almaty' }, custom_attributes: { 'player_id' => '42' })
    attach_avatar(contact) unless spec[:avatar] == false
    conversation = create(:conversation, account: account, inbox: inboxes[spec.fetch(:inbox, :widget)], contact: contact,
                                         additional_attributes: { 'chat_id' => 7 })
    script.each { |type, minutes, options| add_message(conversation, type, minutes, options || {}) }
    if spec[:resolved]
      create(:reporting_event, account: account, conversation: conversation, name: 'conversation_resolved', event_end_time: ago(spec[:resolved]))
    end
    conversation.update_columns(columns_for(spec)) # rubocop:disable Rails/SkipsModelValidations
    conversation.reload
  end

  def with_production_code_path
    controller = Api::V1::Accounts::ConversationsController
    original_paths = controller.view_paths
    controller.prepend_view_path(legacy_views)
    allow(Conversations::ListRowPreloader).to receive(:new).and_return(instance_double(Conversations::ListRowPreloader, call: nil))
    allow_any_instance_of(Conversations::FilterService).to receive(:base_relation).and_wrap_original do |original| # rubocop:disable RSpec/AnyInstance
      original.call.includes(:messages)
    end
    yield
  ensure
    controller.view_paths = original_paths
    allow(Conversations::ListRowPreloader).to receive(:new).and_call_original
    allow_any_instance_of(Conversations::FilterService).to receive(:base_relation).and_call_original # rubocop:disable RSpec/AnyInstance
  end

  def body_of(user, (path, params))
    if path.end_with?('/filter')
      post path, headers: user.create_new_auth_token, params: params, as: :json
    else
      get path, headers: user.create_new_auth_token, params: params
    end
    expect(response).to have_http_status(:ok)
    response.body
  end

  def rows_of(body)
    parsed = JSON.parse(body)
    parsed.dig('data', 'payload') || parsed['payload']
  end

  def expect_identical(user, request)
    production = nil
    with_production_code_path { production = body_of(user, request) }
    current = body_of(user, request)

    expect(rows_of(production)).to be_present
    expect(current).to eq(production)
  end

  def requests
    archive = { status: 'resolved', assignee_type: 'resolved', sort_by: 'priority_desc' }
    open = { status: 'open', assignee_type: 'all' }
    index = {
      'Archive page 1' => archive.merge(page: 1), 'Archive page 2' => archive.merge(page: 2),
      'Archive page 1, last activity sort' => archive.merge(sort_by: 'last_activity_at_desc', page: 1),
      'Open, all, page 1' => open.merge(page: 1), 'Open, all, page 2' => open.merge(page: 2),
      'Open, mine' => open.merge(assignee_type: 'me'), 'Open, unassigned' => open.merge(assignee_type: 'unassigned'),
      'Open, priority' => open.merge(sort_by: 'priority_desc'), 'Open, waiting since' => open.merge(sort_by: 'waiting_since_asc'),
      'Pending tab' => { status: 'pending', assignee_type: 'pending' }, 'Waiting tab' => { status: 'stand_by', assignee_type: 'stand_by' },
      'Snoozed' => { status: 'snoozed', assignee_type: 'all' },
      'All statuses, created, page 1' => { status: 'all', sort_by: 'created_at_asc', page: 1 },
      'All statuses, created, page 3' => { status: 'all', sort_by: 'created_at_desc', page: 3 }
    }
    index.transform_values { |params| ["/api/v1/accounts/#{account.id}/conversations", params] }.merge(filter_requests, rows_request)
  end

  def filter_requests
    by_status = ->(status) { [{ attribute_key: 'status', filter_operator: 'equal_to', values: [status], query_operator: nil }] }
    {
      'Filter open, page 1' => { payload: by_status.call('open'), page: 1 }, 'Filter open, page 2' => { payload: by_status.call('open'), page: 2 },
      'Filter resolved, page 2' => { payload: by_status.call('resolved'), page: 2 }
    }.transform_values { |params| ["/api/v1/accounts/#{account.id}/conversations/filter", params] }
  end

  def rows_request
    { 'Rows of every conversation' => ["/api/v1/accounts/#{account.id}/conversations/rows", { ids: conversations.values.map(&:display_id) }] }
  end

  shared_examples 'the production body' do |names|
    names.each do |name|
      it("renders #{name} byte for byte like production") { expect_identical(user, requests.fetch(name)) }
    end
  end

  every_request = ['Archive page 1', 'Archive page 2', 'Archive page 1, last activity sort', 'Open, all, page 1', 'Open, all, page 2',
                   'Open, mine', 'Open, unassigned', 'Open, priority', 'Open, waiting since', 'Pending tab', 'Waiting tab', 'Snoozed',
                   'All statuses, created, page 1', 'All statuses, created, page 3', 'Filter open, page 1', 'Filter open, page 2',
                   'Filter resolved, page 2', 'Rows of every conversation']

  context 'with an administrator' do
    let(:user) { people[:admin] }

    it_behaves_like 'the production body', every_request
  end

  context 'with an agent of a team (dialogue segregation)' do
    let(:user) { people[:team_agent] }

    it_behaves_like 'the production body',
                    ['Archive page 1', 'Archive page 2', 'Open, all, page 1', 'Filter open, page 1', 'Rows of every conversation']
  end

  context 'with an agent of a custom role (enterprise permission filter)' do
    let(:user) { people[:role_agent] }

    it_behaves_like 'the production body', ['Open, all, page 1', 'Archive page 1', 'Filter open, page 1', 'Rows of every conversation']
  end

  context 'with the SLA feature (enterprise partial)' do
    let(:user) { people[:admin] }

    before do
      account.enable_features!('sla')
      policy = create(:sla_policy, account: account)
      conversations.values_at(:open_mine, :resolved_1, :pending).each do |conversation|
        conversation.update_columns(sla_policy_id: policy.id) # rubocop:disable Rails/SkipsModelValidations
        applied_sla = create(:applied_sla, account: account, conversation: conversation, sla_policy: policy)
        create(:sla_event, applied_sla: applied_sla, conversation: conversation)
      end
    end

    it_behaves_like 'the production body', ['Archive page 1', 'Open, all, page 1', 'Pending tab', 'Filter open, page 1', 'Rows of every conversation']
  end
end
