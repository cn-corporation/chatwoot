# Find the various telegram payload samples here: https://core.telegram.org/bots/webhooks#testing-your-bot-with-updates
# https://core.telegram.org/bots/api#available-types

class Telegram::UpdateMessageService
  include ::Telegram::MediaAttachment
  pattr_initialize [:inbox!, :params!]

  def perform
    transform_business_message!
    find_contact_inbox
    find_conversation
    find_message
    update_message
  rescue StandardError => e
    Rails.logger.error "Error while processing telegram message update #{e.message}"
  end

  private

  def find_contact_inbox
    @contact_inbox = inbox.contact_inboxes.find_by!(source_id: params[:edited_message][:chat][:id])
  end

  def find_conversation
    @conversation = @contact_inbox.conversations.last
  end

  def find_message
    @message = @conversation.messages.find_by(source_id: params[:edited_message][:message_id])
  end

  def update_message
    assign_content
    previous_files = media_replaced? ? replace_media : []

    ActiveRecord::Base.transaction do
      @message.save!
      @message.attachments.destroy(*previous_files) if previous_files.present?
    end
  end

  def assign_content
    @message.content = telegram_message[:text].presence || telegram_message[:caption].presence || @message.content
  end

  def media_replaced?
    return false if telegram_message[:voice].present?

    unique_id = telegram_media_file&.dig(:file_unique_id)
    unique_id.present? && unique_id != @message.content_attributes&.dig(FILE_UNIQUE_ID_KEY)
  end

  def replace_media
    previous_files = @message.attachments.select(&:with_attached_file?)
    original_attributes = @message.content_attributes
    new_attachment = download_new_media
    return [] unless new_attachment

    return previous_files if new_attachment.valid?

    discard_attachment(new_attachment, original_attributes)
    []
  end

  def download_new_media
    attach_files.tap do |attachment|
      Rails.logger.warn "Telegram edited media: new file unavailable for message #{@message.id}, keeping previous file" unless attachment
    end
  rescue StandardError => e
    Rails.logger.warn "Telegram edited media: download failed for message #{@message.id} (#{e.class}), keeping previous file"
    nil
  end

  def discard_attachment(attachment, original_attributes)
    @message.attachments.delete(attachment)
    @message.content_attributes = original_attributes
    Rails.logger.warn "Telegram edited media: new file rejected by validation for message #{@message.id}, keeping previous file"
  end

  def telegram_message
    params[:edited_message]
  end

  def transform_business_message!
    params[:edited_message] = params[:edited_business_message] if params[:edited_business_message].present?
  end
end
