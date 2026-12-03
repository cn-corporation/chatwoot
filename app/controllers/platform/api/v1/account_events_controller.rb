class Platform::Api::V1::AccountEventsController < PlatformController
  DEFAULT_LIMIT = 500
  MAX_LIMIT = 1_000

  before_action :set_resource
  before_action :validate_platform_app_permissible
  before_action :ensure_event_log_installed
  before_action :set_limit

  # Streams the account's id-only event log after the given cursor. Responds 400 for an undecodable or present but empty
  # cursor or a non-positive / non-integer limit, 410 once the cursor has fallen behind pruned rows, and 503 while the
  # event log is only partially installed.
  def index
    prune
    page = EventLog::Reader.new(account_id: @resource.id).read(cursor: cursor_param, limit: @limit)
    response.headers['Cache-Control'] = 'no-store'
    render json: { events: page.events, cursor: page.cursor, has_more: page.has_more, oldest_open_tx_age_ms: page.oldest_open_tx_age_ms }
  rescue EventLog::Cursor::Invalid
    render_error('invalid_cursor', :bad_request)
  rescue EventLog::Reader::Expired
    render_error('cursor_expired', :gone)
  end

  private

  def set_resource
    @resource = Account.find(params[:account_id])
  end

  def cursor_param
    params[:cursor].to_s if params.key?(:cursor)
  end

  def ensure_event_log_installed
    render_error('event_log_incomplete', :service_unavailable) unless EventLog::Installation.complete?
  end

  def set_limit
    return @limit = DEFAULT_LIMIT unless params.key?(:limit)

    value = Integer(params[:limit].to_s, 10, exception: false)
    return render_error('invalid_limit', :bad_request) if value.nil? || value < 1

    @limit = [value, MAX_LIMIT].min
  end

  def prune
    EventLog::Pruner.call
  rescue StandardError => e
    Rails.logger.warn("EventLog pruning failed: #{e.class}: #{e.message}")
  end

  def render_error(code, status)
    response.headers['Cache-Control'] = 'no-store'
    render json: { error: code }, status: status
  end
end
