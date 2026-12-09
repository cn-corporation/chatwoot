# Bonus requests of the conversation's player, sent to the VIP managers through the mono-cms external API.
# The CMS token stays on this server: the dashboard calls these actions with the agent's own session, and the sender,
# the Telegram id and the idempotency key are set here, never taken from the browser. Unlike the other conversation
# controllers it does not include SupportWorkflowLock, whose row lock would be held through the CMS call; nothing here
# writes to the conversation.
class Api::V1::Accounts::Conversations::BonusRequestsController < Api::V1::Accounts::BaseController
  ITEM_FIELDS = %w[
    id player_id status comment sent_by approved_amount chip_task_status resolved_by resolution_comment created_at resolved_at
  ].freeze
  PLAYER_ID_FORMAT = /\A\d{4}-\d{4}\z/
  REQUEST_KEY_FORMAT = /\A[A-Za-z0-9-]{16,64}\z/
  TELEGRAM_ID_FORMAT = /\A\d{1,19}\z/
  MAX_COMMENT_LENGTH = 2000
  LIST_LIMIT = 20
  CREATE_LIMIT = 20
  CREATE_WINDOW = 10.minutes

  before_action :conversation
  before_action :ensure_configured

  rescue_from MonoCms::BonusRequestsClient::Error, with: :render_cms_error

  def index
    items = player_known? ? client.list(limit: LIST_LIMIT, **list_filter)['items'] : []
    render json: { player_id: default_player_id, telegram_id: telegram_id, payload: Array(items).map { |item| present(item) } }
  end

  def create
    player_id = params[:player_id].to_s.strip.presence || default_player_id
    comment = params[:comment].to_s.strip
    invalid = invalid_param(player_id, comment)
    return render_error(:unprocessable_entity, invalid) if invalid
    return render_error(:too_many_requests, 'rate_limited') unless within_create_limit?

    result = client.create(player_id: player_id, telegram_id: telegram_id, comment: comment, sent_by: sent_by, idempotency_key: idempotency_key)
    log_created(result)
    render json: { duplicate: result['duplicate'] == true, payload: present(result['item']) }
  end

  private

  def conversation
    @conversation = Current.account.conversations.find_by!(display_id: params[:conversation_id])
    authorize @conversation, :show?
  end

  def ensure_configured
    render_error(:service_unavailable, 'not_configured') unless MonoCms::BonusRequestsClient.configured?
  end

  def client
    @client ||= MonoCms::BonusRequestsClient.new
  end

  # The Telegram user of the conversation: the contact inbox's source id in a Telegram inbox, which agents cannot edit.
  def telegram_id
    return @telegram_id if defined?(@telegram_id)

    source = if @conversation.inbox.channel_type == 'Channel::Telegram'
               @conversation.contact_inbox&.source_id
             else
               @conversation.contact&.additional_attributes&.dig('social_telegram_user_id')
             end
    @telegram_id = TELEGRAM_ID_FORMAT.match?(source.to_s) ? source.to_i : nil
  end

  # The ClubGG id of the contact: chatwoot-extra renames enriched contacts to it, the poker contact form keeps it in
  # additional_attributes.player_id.
  def default_player_id
    return @default_player_id if defined?(@default_player_id)

    contact = @conversation.contact
    candidates = [contact&.name, contact&.additional_attributes&.dig('player_id')].map { |value| value.to_s.strip }
    @default_player_id = candidates.find { |value| real_player_id?(value) }
  end

  def player_known?
    telegram_id.present? || default_player_id.present?
  end

  def list_filter
    telegram_id ? { telegram_id: telegram_id } : { player_id: default_player_id }
  end

  def invalid_param(player_id, comment)
    return 'invalid_player_id' unless real_player_id?(player_id)
    return 'invalid_comment' if comment.empty? || comment.length > MAX_COMMENT_LENGTH

    'invalid_request_key' unless REQUEST_KEY_FORMAT.match?(params[:request_key].to_s)
  end

  def real_player_id?(value)
    PLAYER_ID_FORMAT.match?(value.to_s) && value != '0000-0000'
  end

  def sent_by
    "#{Current.user.name} (Chatwoot ##{Current.user.id})".truncate(255)
  end

  def idempotency_key
    "cw-#{Current.account.id}-#{@conversation.display_id}-#{Current.user.id}-#{params[:request_key]}"
  end

  def within_create_limit?
    key = "bonus_requests:create:#{Current.account.id}:#{Current.user.id}"
    count = Redis::Alfred.incr(key)
    Redis::Alfred.expire(key, CREATE_WINDOW.to_i) if count == 1
    count <= CREATE_LIMIT
  end

  def present(item)
    item.to_h.slice(*ITEM_FIELDS)
  end

  def log_created(result)
    Rails.logger.info(
      "[BonusRequests] request #{result.dig('item', 'id')} (duplicate: #{result['duplicate'] == true}) " \
      "account #{Current.account.id} conversation #{@conversation.display_id} user #{Current.user.id}"
    )
  end

  def render_cms_error(error)
    return render_error(:gateway_timeout, 'cms_timeout') if error.timeout?
    return render json: { code: 'cms_rejected', error: error.detail }, status: error.status if [409, 422].include?(error.status)

    Rails.logger.error("[BonusRequests] #{error.message}")
    render_error(:bad_gateway, 'cms_unavailable')
  end

  def render_error(status, code)
    render json: { code: code }, status: status
  end
end
