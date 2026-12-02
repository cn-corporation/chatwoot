module Telegram::MediaAttachment
  include ::FileTypeHelper

  FILE_UNIQUE_ID_KEY = 'telegram_file_unique_id'.freeze

  private

  # The Telegram message hash (message, business_message or edited_message) the media is read from.
  def telegram_message
    raise NotImplementedError
  end

  # Downloads the media of the Telegram message and builds a file attachment on @message.
  # Records the Telegram file_unique_id in the message content_attributes. Returns the built attachment or nil.
  def attach_files
    return unless telegram_media_file

    file_download_path = inbox.channel.get_telegram_file_path(telegram_media_file[:file_id])
    if file_download_path.blank?
      Rails.logger.info "Telegram file download path is blank for #{telegram_media_file[:file_id]} : inbox_id: #{inbox.id}"
      return
    end

    attachment_file = Down.download(file_download_path)
    attachment = @message.attachments.new(
      account_id: @message.account_id,
      file_type: file_content_type,
      file: {
        io: attachment_file,
        filename: attachment_file.original_filename,
        content_type: attachment_file.content_type
      }
    )
    store_telegram_file_unique_id
    attachment
  end

  def store_telegram_file_unique_id
    unique_id = telegram_media_file[:file_unique_id]
    return if unique_id.blank?

    @message.content_attributes = (@message.content_attributes || {}).merge(FILE_UNIQUE_ID_KEY => unique_id)
  end

  def telegram_media_file
    @telegram_media_file ||= visual_media_params ||
                             telegram_message[:voice].presence ||
                             telegram_message[:audio].presence ||
                             telegram_message[:document].presence
  end

  def visual_media_params
    telegram_message[:photo].presence&.last ||
      telegram_message.dig(:sticker, :thumb).presence ||
      telegram_message[:video].presence ||
      telegram_message[:video_note].presence
  end

  def file_content_type
    return :image if image_message?
    return :audio if audio_message?
    return :video if video_message?

    file_type(telegram_message[:document][:mime_type])
  end

  def image_message?
    telegram_message[:photo].present? || telegram_message.dig(:sticker, :thumb).present?
  end

  def audio_message?
    telegram_message[:audio].present?
  end

  def voice_message?
    telegram_message[:voice].present?
  end

  def video_message?
    telegram_message[:video].present? || telegram_message[:video_note].present?
  end
end
