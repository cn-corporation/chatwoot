# Writes typing activity, which never touches the database, into the cw_events log.
class EventLogListener < BaseListener
  def conversation_typing_on(event)
    log_typing(event, 'I')
  end

  def conversation_typing_off(event)
    log_typing(event, 'D')
  end

  private

  def log_typing(event, operation)
    conversation = event.data[:conversation]
    performer = performer_attributes(event.data[:user])
    return if performer.nil?

    CwEvent.insert!(typing_row(conversation, operation, performer, event.data[:is_private])) # rubocop:disable Rails/SkipsModelValidations
  rescue StandardError => e
    Rails.logger.warn("EventLogListener typing failed for conversation #{conversation&.display_id}: #{e.class}: #{e.message}")
  end

  def performer_attributes(performer)
    case performer
    when User then { user_id: performer.id }
    when Contact then { record_id: performer.id }
    end
  end

  def typing_row(conversation, operation, performer, is_private)
    {
      account_id: conversation.account_id,
      kind: 'typing',
      op: operation,
      conversation_id: conversation.id,
      conversation_display_id: conversation.display_id,
      inbox_id: conversation.inbox_id,
      changed_columns: is_private ? ['private'] : nil
    }.merge(performer)
  end
end
