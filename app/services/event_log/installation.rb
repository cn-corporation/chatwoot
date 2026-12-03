# Tells whether the event log is fully installed: every cw_events_* trigger the migrations create exists on its table
# and is enabled, and cw_event_prune_marks exists. A partial install (a trigger migration that hit its lock_timeout
# while the app still booted) would silently drop events, so the stream must refuse to serve until it is fixed.
# The answer is cached per process for CACHE_TTL.
class EventLog::Installation
  TRIGGERS = {
    'cw_events_conversations_tr' => 'conversations',
    'cw_events_messages_tr' => 'messages',
    'cw_events_attachments_tr' => 'attachments',
    'cw_events_participants_tr' => 'conversation_participants',
    'cw_events_labels_tr' => 'taggings',
    'cw_events_contacts_tr' => 'contacts',
    'cw_events_notifications_tr' => 'notifications',
    'cw_events_account_users_tr' => 'account_users',
    'cw_events_inbox_members_tr' => 'inbox_members',
    'cw_events_team_members_tr' => 'team_members',
    'cw_events_retention_sessions_tr' => 'retention_sessions',
    'cw_events_agent_tokens_tr' => 'access_tokens'
  }.freeze
  CACHE_TTL = 60.seconds
  ENABLED_TRIGGERS = <<~SQL.squish.freeze
    SELECT t.tgname, c.relname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
    WHERE NOT t.tgisinternal AND t.tgenabled IN ('O', 'A') AND t.tgname LIKE 'cw\\_events\\_%' AND pg_table_is_visible(c.oid)
  SQL
  PRUNE_MARKS_TABLE = "SELECT to_regclass('cw_event_prune_marks') IS NOT NULL".freeze

  @mutex = Mutex.new
  @checked_at = nil
  @complete = false

  class << self
    # @param now [Time] reference time for the cache
    # @return [Boolean] true when all TRIGGERS are present and enabled and cw_event_prune_marks exists
    def complete?(now: Time.current)
      @mutex.synchronize do
        if @checked_at.nil? || now >= @checked_at + CACHE_TTL
          @complete = check
          @checked_at = now
        end
        @complete
      end
    end

    # Forgets the cached answer so the next call checks the database again. Used by specs.
    def reset!
      @mutex.synchronize { @checked_at = nil }
    end

    private

    def check
      connection = CwEvent.connection
      (TRIGGERS.to_a - connection.select_rows(ENABLED_TRIGGERS)).empty? && connection.select_value(PRUNE_MARKS_TABLE)
    end
  end
end
