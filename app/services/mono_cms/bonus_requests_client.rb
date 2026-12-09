class MonoCms::BonusRequestsClient
  PATH = '/api/v2/external/bonus-requests'.freeze
  OPEN_TIMEOUT = 5
  READ_TIMEOUT = 15
  NETWORK_ERRORS = [Timeout::Error, SystemCallError, SocketError, OpenSSL::SSL::SSLError, HTTParty::Error, JSON::ParserError].freeze

  class NotConfigured < StandardError; end

  class Error < StandardError
    attr_reader :status, :detail

    def initialize(status, detail)
      @status = status
      @detail = detail
      super("mono-cms bonus requests answered #{status}: #{detail}")
    end

    # Whether the CMS did not answer in time. A create may then have been stored, so it is retried with the same key.
    def timeout?
      status.zero? && detail == 'timeout'
    end
  end

  # Whether MONO_CMS_API_URL and MONO_CMS_API_TOKEN are both set. The token is mono-cms's CMS_API_TOKEN: it is read
  # only by this class and never rendered into a page.
  def self.configured?
    ENV['MONO_CMS_API_URL'].present? && ENV['MONO_CMS_API_TOKEN'].present?
  end

  def initialize
    raise NotConfigured, 'MONO_CMS_API_URL and MONO_CMS_API_TOKEN must be set' unless self.class.configured?

    @base_url = ENV.fetch('MONO_CMS_API_URL').delete_suffix('/')
    @token = ENV.fetch('MONO_CMS_API_TOKEN')
  end

  # Creates a pending bonus request for the VIP managers. Returns the CMS body: `duplicate` and `item`.
  # The CMS answers a repeated idempotency_key with the stored request instead of a new one.
  def create(player_id:, telegram_id:, comment:, sent_by:, idempotency_key:)
    body = { player_id: player_id, comment: comment, sent_by: sent_by, idempotency_key: idempotency_key }
    body[:telegram_id] = telegram_id if telegram_id
    perform(:post, body: body.to_json)
  end

  # Lists the latest requests of one player, by Telegram id or by ClubGG player id. Returns the CMS page: `items`, `total`.
  def list(limit:, telegram_id: nil, player_id: nil)
    query = { limit: limit }
    query[:telegram_id] = telegram_id if telegram_id
    query[:player_id] = player_id if player_id
    perform(:get, query: query)
  end

  private

  def perform(method, **)
    response = HTTParty.public_send(
      method, "#{@base_url}#{PATH}",
      headers: { 'Content-Type' => 'application/json', 'Accept' => 'application/json', 'X-API-Token' => @token },
      open_timeout: OPEN_TIMEOUT, read_timeout: READ_TIMEOUT, **
    )
    body = response.parsed_response
    return body if response.success? && body.is_a?(Hash)

    raise Error.new(response.code, detail_of(body))
  rescue *NETWORK_ERRORS => e
    raise Error.new(0, e.is_a?(Timeout::Error) ? 'timeout' : e.class.name)
  end

  def detail_of(body)
    detail = body['detail'] if body.is_a?(Hash)
    detail.is_a?(String) ? detail.truncate(500) : 'unexpected response'
  end
end
