# Finds the conversation list rows for the given display ids that ConversationFinder#perform lists for this user under at
# least one of its tabs. Builds on that finder's list base, ConversationFinder#find_all_conversations (the
# Conversations::PermissionFilterService visibility, enterprise custom roles included), narrowed by display id, and applies its
# dialogue segregation the way the tabs do: the open, pending, snoozed and stand_by tabs are segregated (administrators are
# exempt), the resolved tab is not. Rows carry the list's preloads and are ordered by last activity, newest first, ties broken
# by the newest id.
class ConversationRowsFinder < ConversationFinder
  def initialize(current_user, display_ids)
    super(current_user, {})
    @display_ids = display_ids
  end

  # Returns the rows as an ActiveRecord::Relation.
  def rows_relation
    @conversations = find_all_conversations.where(display_id: @display_ids)
    resolved = @conversations.resolved
    filter_by_dialogue_segregation
    @conversations = resolved.or(@conversations) unless @is_admin
    conversations_base_query.sort_on_last_activity_at(:desc).order(id: :desc)
  end
end
