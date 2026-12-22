module ConversationTelegramUser
  TELEGRAM_ID_FORMAT = /\A\d{1,19}\z/

  private

  # The Telegram user of @conversation: the contact inbox's source id in a Telegram inbox, which agents cannot edit.
  def telegram_id
    return @telegram_id if defined?(@telegram_id)

    source = if @conversation.inbox.channel_type == 'Channel::Telegram'
               @conversation.contact_inbox&.source_id
             else
               @conversation.contact&.additional_attributes&.dig('social_telegram_user_id')
             end
    @telegram_id = TELEGRAM_ID_FORMAT.match?(source.to_s) ? source.to_i : nil
  end
end
