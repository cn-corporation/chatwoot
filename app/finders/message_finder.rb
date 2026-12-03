class MessageFinder
  def initialize(conversation, params)
    @conversation = conversation
    @params = params
  end

  def perform
    current_messages
  end

  private

  # The conversation's messages up to the workflow epoch the conversation was loaded with. A message's epoch never exceeds its
  # conversation's current one, so this only leaves out messages written after a retention session started or ended since the
  # conversation was read.
  def conversation_messages
    scope = @conversation.messages.where(workflow_epoch: ..@conversation.workflow_epoch)
    scope = scope.support if @params[:support_only].present?
    scope.includes(attachments: [{ file_attachment: :blob }, { message: :inbox }], sender: [:account_users, { avatar_attachment: :blob }])
  end

  def messages
    return conversation_messages if @params[:filter_internal_messages].blank?

    conversation_messages.where.not('private = ? OR message_type = ?', true, 2)
  end

  def current_messages
    if @params[:after].present? && @params[:before].present?
      messages_between(@params[:after].to_i, @params[:before].to_i)
    elsif @params[:before].present?
      messages_before(@params[:before].to_i)
    elsif @params[:after].present?
      messages_after(@params[:after].to_i)
    else
      messages_latest
    end
  end

  def messages_after(after_id)
    messages.reorder(message_order(:asc)).where('id > ?', after_id).limit(100)
  end

  def messages_before(before_id)
    messages.reorder(message_order(:desc)).where('id < ?', before_id).limit(20).reverse
  end

  def messages_between(after_id, before_id)
    messages.reorder(message_order(:asc)).where('id >= ? AND id < ?', after_id, before_id).limit(1000)
  end

  def messages_latest
    messages.reorder(message_order(:desc)).limit(20).reverse
  end

  def message_order(direction)
    @params[:sort_by_id].present? ? { id: direction } : { created_at: direction }
  end
end
