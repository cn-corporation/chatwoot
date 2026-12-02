require 'rails_helper'

RSpec.describe SortHandler do
  let(:base_time) { Time.zone.parse('2026-11-01 12:00:00') }
  let!(:account) { create(:account) }
  let!(:agent) { create(:user, account: account, role: :agent) }
  let!(:inbox) { create(:inbox, account: account) }
  let!(:other_inbox) { create(:inbox, account: account) }
  let!(:fixture) { build_fixture }

  before do
    foreign_inbox = create(:inbox, account: create(:account))
    create_conversation(account: foreign_inbox.account, inbox: foreign_inbox, updated: 1, resolved: [0.1, 0.2],
                        other_events: { 'first_response' => 0.1 })
  end

  def hours_ago(hours)
    base_time - hours.hours
  end

  def create_event(conversation, name, end_hours_ago)
    create(:reporting_event, name: name, account: conversation.account, inbox: conversation.inbox, user: agent, conversation: conversation,
                             event_end_time: end_hours_ago && hours_ago(end_hours_ago))
  end

  def create_conversation(updated:, archived: nil, resolved: [], other_events: {}, **attributes)
    conversation = travel_to(hours_ago(updated)) do
      create(:conversation, account: account, inbox: inbox, status: :resolved, retention_archived_at: archived && hours_ago(archived), **attributes)
    end
    resolved.each { |end_hours_ago| create_event(conversation, 'conversation_resolved', end_hours_ago) }
    other_events.each { |name, end_hours_ago| create_event(conversation, name, end_hours_ago) }
    conversation
  end

  def build_fixture
    {
      archived_later: create_conversation(updated: 21, resolved: [8], archived: 0.5),
      other_names: create_conversation(updated: 22, resolved: [9], other_events: { 'first_response' => 1, 'conversation_opened' => 0.2 }),
      many: create_conversation(updated: 23, resolved: [10, 2, 7]),
      archived_earlier: create_conversation(updated: 24, resolved: [3], archived: 20),
      one: create_conversation(updated: 25, resolved: [5]),
      null_end: create_conversation(updated: 26, resolved: [nil, 11]),
      other_inbox: create_conversation(inbox: other_inbox, updated: 27, resolved: [1.5]),
      reopened: create_conversation(status: :open, updated: 28, resolved: [6]),
      archived_only: create_conversation(updated: 29, archived: 4),
      tie_a: create_conversation(updated: 30, resolved: [4]),
      tie_b: create_conversation(updated: 31, resolved: [4]),
      none_a: create_conversation(updated: 40, other_events: { 'first_response' => 0.3 }),
      none_b: create_conversation(updated: 41)
    }
  end

  def legacy_sort(relation, direction)
    sql_direction = direction.to_s.upcase
    latest_resolved = ReportingEvent.where(name: 'conversation_resolved')
                                    .select('conversation_id, MAX(event_end_time) AS resolved_at')
                                    .group(:conversation_id)
                                    .to_sql
    relation.joins("LEFT JOIN (#{latest_resolved}) latest_resolved ON latest_resolved.conversation_id = conversations.id")
            .order(Arel.sql("GREATEST(latest_resolved.resolved_at, conversations.retention_archived_at) #{sql_direction} NULLS LAST, " \
                            "conversations.updated_at #{sql_direction}"))
  end

  def ids_of(*names)
    names.map { |name| fixture.fetch(name).id }
  end

  describe 'Conversation.sort_on_last_resolved_at, equivalence with the previous GROUP BY implementation' do
    let(:relation) { Conversation.where(account_id: account.id) }

    it 'orders the fixture by the latest resolve or archive time, newest first, ties by updated_at' do
      expect(Conversation.sort_on_last_resolved_at(:desc).where(account_id: account.id).map(&:id)).to eq(
        ids_of(:archived_later, :other_inbox, :many, :archived_earlier, :archived_only, :tie_a, :tie_b, :one, :reopened, :other_names,
               :null_end, :none_a, :none_b)
      )
    end

    it 'matches the previous order descending' do
      expect(relation.sort_on_last_resolved_at(:desc).map(&:id)).to eq(legacy_sort(relation, :desc).map(&:id))
    end

    it 'matches the previous order ascending' do
      expect(relation.sort_on_last_resolved_at(:asc).map(&:id)).to eq(legacy_sort(relation, :asc).map(&:id))
      expect(relation.sort_on_last_resolved_at(:asc).map(&:id).last(2)).to eq(ids_of(:none_b, :none_a))
    end

    it 'matches the previous order for string directions and the default direction' do
      expect(relation.sort_on_last_resolved_at('desc').map(&:id)).to eq(legacy_sort(relation, 'desc').map(&:id))
      expect(relation.sort_on_last_resolved_at.map(&:id)).to eq(legacy_sort(relation, :desc).map(&:id))
    end
  end

  describe 'Conversation.sort_on_last_resolved_at through ConversationFinder on the resolved tab' do
    let(:params) { { inbox_id: inbox.id, status: 'resolved', assignee_type: 'resolved', sort_by: 'last_activity_at_desc' } }

    before do
      create(:inbox_member, user: agent, inbox: inbox)
      create(:inbox_member, user: agent, inbox: other_inbox)
      Current.account = account
    end

    it 'returns the first two pages in the previous order' do
      with_modified_env(CONVERSATION_RESULTS_PER_PAGE: '4') do
        first_page = ConversationFinder.new(agent, params.merge(page: 1)).perform[:conversations].map(&:id)
        second_page = ConversationFinder.new(agent, params.merge(page: 2)).perform[:conversations].map(&:id)
        expected = legacy_sort(Conversation.where(account_id: account.id, inbox_id: inbox.id).resolved, :desc).map(&:id)

        expect(first_page).to eq(expected.first(4))
        expect(second_page).to eq(expected[4, 4])
        expect(first_page + second_page).to eq(
          ids_of(:archived_later, :many, :archived_earlier, :archived_only, :tie_a, :tie_b, :one, :other_names)
        )
      end
    end
  end
end
