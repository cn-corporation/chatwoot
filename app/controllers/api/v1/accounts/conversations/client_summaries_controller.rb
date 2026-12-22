# Who invited the conversation's player and the player's first successful deposit, read from mono-crm for the contact panel.
# The mono-crm secret stays on this server: the dashboard calls this action with the agent's own session, and the Telegram
# id and the inbox are taken from the conversation, never from the browser.
class Api::V1::Accounts::Conversations::ClientSummariesController < Api::V1::Accounts::BaseController
  TELEGRAM_ID_FORMAT = /\A\d{1,19}\z/

  before_action :conversation
  before_action :ensure_configured

  rescue_from MonoCrm::ClientSummaryClient::Error, with: :render_crm_error

  def show
    render json: { inviter_id: nil, first_deposit: nil }.merge(telegram_id ? find_summary.symbolize_keys : {})
  end

  private

  def conversation
    @conversation = Current.account.conversations.find_by!(display_id: params[:conversation_id])
    authorize @conversation, :show?
  end

  def ensure_configured
    render json: { code: 'not_configured' }, status: :service_unavailable unless MonoCrm::ClientSummaryClient.configured?
  end

  # The Telegram user of the conversation: only the contact inbox's source id of a Telegram inbox. The Telegram id among the
  # contact's attributes is not used, as agents can edit it and could then look up any player.
  def telegram_id
    return unless @conversation.inbox.channel_type == 'Channel::Telegram'

    @conversation.contact_inbox&.source_id.to_s[TELEGRAM_ID_FORMAT]
  end

  def find_summary
    MonoCrm::ClientSummaryClient.new.find(telegram_id: telegram_id, account_id: Current.account.id, inbox_id: @conversation.inbox_id)
  end

  def render_crm_error(error)
    Rails.logger.error("[ClientSummary] #{error.message}")
    render json: { code: 'crm_unavailable' }, status: :bad_gateway
  end
end
