# == Schema Information
#
# Table name: channel_telegram
#
#  id         :bigint           not null, primary key
#  bot_name   :string
#  bot_token  :string           not null
#  created_at :datetime         not null
#  updated_at :datetime         not null
#  account_id :integer          not null
#
# Indexes
#
#  index_channel_telegram_on_bot_token  (bot_token) UNIQUE
#

class Channel::Telegram < ApplicationRecord
  include Channelable
  include Telegram::ApiConcern

  # TODO: Remove guard once encryption keys become mandatory (target 3-4 releases out).
  encrypts :bot_token, deterministic: true if Chatwoot.encryption_configured?

  self.table_name = 'channel_telegram'
  EDITABLE_ATTRS = [:bot_token].freeze

  before_validation :ensure_valid_bot_token, on: :create
  validates :bot_token, presence: true, uniqueness: true
  before_save :setup_telegram_webhook

  def name
    'Telegram'
  end

  def telegram_api_url
    "https://api.telegram.org/bot#{bot_token}"
  end

  def send_message_on_telegram(message)
    if message.attachments.present?
      service = message.retention_session_id.present? ? Retention::TelegramAttachmentsService : Telegram::SendAttachmentsService
      return service.new(message: message).perform
    end

    send_message(message) if message.outgoing_content.present?
  end

  def edit_message_on_telegram(chat_id:, message_id:, text:, business_connection_id: nil)
    text_payload = convert_markdown_to_telegram_html(text)

    business_body = {}
    business_body[:business_connection_id] = business_connection_id if business_connection_id

    with_chat_throttle(chat_id) do
      with_429_retry do
        HTTParty.post("#{telegram_api_url}/editMessageText",
                      body: {
                        chat_id: chat_id,
                        message_id: message_id,
                        text: text_payload,
                        parse_mode: 'HTML'
                      }.merge(business_body))
      end
    end
  end

  def edit_message_caption_on_telegram(chat_id:, message_id:, caption:, business_connection_id: nil)
    caption_payload = convert_markdown_to_telegram_html(caption)

    business_body = {}
    business_body[:business_connection_id] = business_connection_id if business_connection_id

    with_chat_throttle(chat_id) do
      with_429_retry do
        HTTParty.post("#{telegram_api_url}/editMessageCaption",
                      body: {
                        chat_id: chat_id,
                        message_id: message_id,
                        caption: caption_payload,
                        parse_mode: 'HTML'
                      }.merge(business_body))
      end
    end
  end

  def delete_message_on_telegram(chat_id:, message_id:, business_connection_id: nil)
    business_body = {}
    business_body[:business_connection_id] = business_connection_id if business_connection_id

    with_chat_throttle(chat_id) do
      with_429_retry do
        HTTParty.post("#{telegram_api_url}/deleteMessage",
                      body: {
                        chat_id: chat_id,
                        message_id: message_id
                      }.merge(business_body))
      end
    end
  end

  def get_telegram_profile_image(user_id)
    # get profile image from telegram
    response = with_429_retry { HTTParty.get("#{telegram_api_url}/getUserProfilePhotos", query: { user_id: user_id }) }
    return nil unless response.success?

    photos = response.parsed_response.dig('result', 'photos')
    return if photos.blank?

    get_telegram_file_path(photos.first.last['file_id'])
  end

  def get_telegram_file_path(file_id)
    response = with_429_retry { HTTParty.get("#{telegram_api_url}/getFile", query: { file_id: file_id }) }
    return nil unless response.success?

    "https://api.telegram.org/file/bot#{bot_token}/#{response.parsed_response['result']['file_path']}"
  end

  def answer_callback_query(callback_query_id)
    with_429_retry do
      HTTParty.post("#{telegram_api_url}/answerCallbackQuery",
                    body: { callback_query_id: callback_query_id })
    end
  end

  def process_error(message, response)
    return unless response.parsed_response['ok'] == false

    # https://github.com/TelegramBotAPI/errors/tree/master/json
    message.external_error = "#{response.parsed_response['error_code']}, #{response.parsed_response['description']}"
    message.status = :failed
    message.save!
  end

  def chat_id(message)
    message.conversation[:additional_attributes]['chat_id']
  end

  def business_connection_id(message)
    message.conversation[:additional_attributes]['business_connection_id']
  end

  def reply_to_message_id(message)
    message.content_attributes['in_reply_to_external_id']
  end

  def convert_markdown_to_telegram_html(text)
    # ref: https://core.telegram.org/bots/api#html-style

    text = text.tr("\u00A0", ' ').delete("\u200B")

    # escape html tags in text. We are subbing \n to <br> since commonmark will strip exta '\n'
    text = CGI.escapeHTML(text.gsub("\n", '<br>'))

    # convert markdown to html
    html = CommonMarker.render_html(text).strip

    # remove all html tags except b, strong, i, em, u, ins, s, strike, del, a, code, pre, blockquote
    stripped_html = Rails::HTML5::SafeListSanitizer.new.sanitize(html, tags: %w[b strong i em u ins s strike del a code pre blockquote],
                                                                       attributes: %w[href])

    # converted escaped br tags to \n
    stripped_html.gsub('&lt;br&gt;', "\n")
  end

  private

  def ensure_valid_bot_token
    response = HTTParty.get("#{telegram_api_url}/getMe")
    unless response.success?
      errors.add(:bot_token, 'invalid token')
      return
    end

    self.bot_name = response.parsed_response['result']['username']
  end

  # Points the bot's webhook at this installation. setWebhook replaces an existing webhook in one call, so the bot is
  # never left without one: deleting it first and then failing to set it (e.g. on Telegram's rate limit) stopped
  # all incoming messages for that bot.
  def setup_telegram_webhook
    response = HTTParty.post("#{telegram_api_url}/setWebhook",
                             body: {
                               url: "#{ENV.fetch('FRONTEND_URL', nil)}/webhooks/telegram/#{bot_token}",
                               allowed_updates: %w[message edited_message callback_query
                                                   business_message edited_business_message business_connection].to_json
                             })
    return if response.success?

    Rails.logger.error("[Telegram] setWebhook failed for channel##{id}: #{response.parsed_response}")
    errors.add(:bot_token, 'error setting up the webook')
  end

  def send_message(message)
    response = message_request(
      chat_id(message),
      message.outgoing_content,
      reply_markup(message),
      reply_to_message_id(message),
      business_connection_id: business_connection_id(message)
    )
    process_error(message, response)
    response.parsed_response['result']['message_id'] if response.success?
  end

  def reply_markup(message)
    return unless message.content_type == 'input_select'

    {
      one_time_keyboard: true,
      inline_keyboard: message.content_attributes['items'].map do |item|
        [
          {
            text: item['title'],
            callback_data: item['value']
          }.tap { |btn| btn[:style] = item['style'] if item['style'] }
        ]
      end
    }.to_json
  end

  def message_request(chat_id, text, reply_markup = nil, reply_to_message_id = nil, business_connection_id: nil)
    text_payload = convert_markdown_to_telegram_html(text)

    business_body = {}
    business_body[:business_connection_id] = business_connection_id if business_connection_id

    with_chat_throttle(chat_id) do
      with_429_retry do
        HTTParty.post("#{telegram_api_url}/sendMessage",
                      body: {
                        chat_id: chat_id,
                        text: text_payload,
                        reply_markup: reply_markup,
                        parse_mode: 'HTML',
                        reply_to_message_id: reply_to_message_id
                      }.merge(business_body))
      end
    end
  end
end
