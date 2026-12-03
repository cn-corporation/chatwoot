# Batch-loads, in a fixed number of queries per page, what the conversation list partial otherwise queries per row, producing
# exactly the per-row values:
# - the unread incoming messages of each conversation (incoming messages of the conversation's account created strictly after
#   +agent_last_seen_at+, all of them when it is nil): the full count and the latest UNREAD_MESSAGES_LIMIT records in the order
#   Conversation#unread_incoming_messages returns them, handed to Conversation#preload_unread_incoming_messages so the row and the
#   conversation block nested in every message push_event_data rendered for that instance reuse them;
# - +messages+: the latest message of the conversation's account (+messages.last+, created_at order), rendered with
#   push_event_data, or none;
# - the last non-activity message: the highest-id non-activity message of the conversation's account whose content_attributes
#   are a JSON object not flagging it as a bot system message (the +non_activity_messages+ order), rendered with push_event_data;
# - the associations the partial reads per row: the assignee's account users, the teams of Current.user and, for the rendered
#   messages, their conversation (the listed instance), attachments with files, sender with avatar and account users, and inbox.
# Each per-conversation lookup is a subquery with the per-row query's conditions, order and limit, so it reads the same index
# range: the unread ones only the messages after +agent_last_seen_at+ (COALESCE to -infinity; created_at is NOT NULL). The
# subqueries are correlated with the rows of a VALUES list holding each given conversation's id, account_id, agent_last_seen_at
# and workflow_epoch as loaded, so they use the values the row is rendered with even when the conversation changed or was deleted
# since. They leave out messages of a workflow epoch above the loaded one (as MessageFinder does): a message's epoch never exceeds
# its conversation's current one, so that only drops messages of a retention session started or ended since the conversation was
# read.
class Conversations::ListRowPreloader
  UNREAD_MESSAGES_LIMIT = 10
  LISTED_ROW = '(?, ?, ?::timestamp, ?)'.freeze
  LISTED_COLUMNS = 'listed (id, account_id, agent_last_seen_at, workflow_epoch)'.freeze
  OWN_MESSAGES_CONDITION = 'messages.conversation_id = listed.id AND messages.account_id = listed.account_id'.freeze
  LOADED_EPOCH_CONDITION = 'messages.workflow_epoch <= listed.workflow_epoch'.freeze
  UNREAD_COUNT = 'CASE WHEN conversations.workflow_epoch = listed.workflow_epoch THEN (%<any_epoch>s) ELSE (%<loaded_epoch>s) END'.freeze
  UNREAD_CONDITION = "messages.created_at > COALESCE(listed.agent_last_seen_at, '-infinity')".freeze
  BOT_SYSTEM_MESSAGE_CONDITION = "messages.content_attributes->>'bot_system_message' = 'true'".freeze
  OBJECT_CONTENT_CONDITION = "json_typeof(messages.content_attributes) = 'object'".freeze
  MESSAGE_ASSOCIATIONS = [{ attachments: { file_attachment: :blob } }, { sender: [:account_users, { avatar_attachment: :blob }] }, :inbox].freeze

  def initialize(conversations)
    @conversations = conversations.to_a
  end

  # Returns { conversation_id => { messages:, unread_count:, unread_count_full:, last_non_activity_message: } } with an entry
  # for every conversation given, after preloading each conversation's unread incoming messages and the rows' associations.
  def call
    return {} if @conversations.empty?

    preload_unread_incoming_messages
    preload_row_associations
    last_messages = per_conversation(own_messages.order(created_at: :desc).limit(1)).index_by(&:conversation_id)
    last_non_activity = per_conversation(last_non_activity_lookup).index_by(&:conversation_id)
    preload_message_associations(last_messages.values + last_non_activity.values)
    @conversations.to_h { |conversation| [conversation.id, row(conversation, last_messages[conversation.id], last_non_activity[conversation.id])] }
  end

  private

  def row(conversation, last_message, last_non_activity_message)
    {
      messages: last_message ? [last_message.push_event_data] : [],
      unread_count: conversation.unread_incoming_messages.count,
      unread_count_full: conversation.unread_incoming_messages_count,
      last_non_activity_message: last_non_activity_message&.push_event_data
    }
  end

  # The listed conversations as a VALUES list aliased +listed+, one row per conversation with the attribute values it was loaded with.
  def listed
    @listed ||= begin
      rows = @conversations.map do |conversation|
        Conversation.sanitize_sql_array([LISTED_ROW, conversation.id, conversation.account_id, conversation.agent_last_seen_at,
                                         conversation.workflow_epoch])
      end
      "(VALUES #{rows.join(', ')}) #{LISTED_COLUMNS}"
    end
  end

  def own_messages(up_to_loaded_epoch: true)
    messages = Message.unscoped.where(OWN_MESSAGES_CONDITION)
    up_to_loaded_epoch ? messages.where(LOADED_EPOCH_CONDITION) : messages
  end

  def unread_incoming(up_to_loaded_epoch: true)
    own_messages(up_to_loaded_epoch: up_to_loaded_epoch).incoming.where(UNREAD_CONDITION)
  end

  # The unread count of each listed conversation, keyed by id. A conversation still at its loaded workflow epoch (read in the same
  # statement) has no message above that epoch, so its count leaves the epoch condition out and stays an index-only scan of
  # index_messages_on_conversation_account_type_created; a conversation that moved to another epoch or was deleted is counted
  # with the condition.
  def unread_counts
    count = format(UNREAD_COUNT, any_epoch: unread_incoming(up_to_loaded_epoch: false).select('COUNT(*)').to_sql,
                                 loaded_epoch: unread_incoming.select('COUNT(*)').to_sql)
    Conversation.unscoped.from(Arel.sql("#{listed} LEFT JOIN conversations ON conversations.id = listed.id"))
                .pluck(Arel.sql('listed.id'), Arel.sql(count)).to_h
  end

  def last_non_activity_lookup
    own_messages.where.not(message_type: :activity).where.not(BOT_SYSTEM_MESSAGE_CONDITION).where(OBJECT_CONTENT_CONDITION)
                .order(id: :desc).limit(1)
  end

  # The messages +lateral+ (a messages relation correlated with the outer +listed+ row) selects for each listed conversation,
  # in the order it selects them, conversation after conversation.
  def per_conversation(lateral)
    Message.unscoped.select('per_conversation.*').from(Arel.sql("#{listed} CROSS JOIN LATERAL (#{lateral.to_sql}) per_conversation")).to_a
  end

  def preload_unread_incoming_messages
    counts = unread_counts
    latest = per_conversation(unread_incoming.order(created_at: :desc).limit(UNREAD_MESSAGES_LIMIT)).group_by(&:conversation_id)
    @conversations.each do |conversation|
      conversation.preload_unread_incoming_messages(latest.fetch(conversation.id, []).reverse, counts.fetch(conversation.id, 0))
    end
  end

  def preload_row_associations
    ActiveRecord::Associations::Preloader.new(records: @conversations, associations: [:inbox, { assignee: :account_users }]).call
    Current.user.teams.load
  end

  def preload_message_associations(messages)
    conversations_by_id = @conversations.index_by(&:id)
    messages.each { |message| message.association(:conversation).target = conversations_by_id[message.conversation_id] }
    ActiveRecord::Associations::Preloader.new(records: messages, associations: MESSAGE_ASSOCIATIONS,
                                              available_records: @conversations.map(&:inbox)).call
  end
end
