class MonoCrm::ClientSummaryClient
  PATH = '/api/v2/crm/support/client-summary'.freeze
  OPEN_TIMEOUT = 3
  READ_TIMEOUT = 10
  NETWORK_ERRORS = [Timeout::Error, SystemCallError, SocketError, OpenSSL::SSL::SSLError, HTTParty::Error, JSON::ParserError].freeze

  class NotConfigured < StandardError; end
  class Error < StandardError; end

  # Whether MONO_CRM_API_URL and MONO_CRM_LOOKUP_SECRET are both set, which is so only on the mono instance. The secret is
  # mono-crm's CHATWOOT_LOOKUP_SECRET: it is read only by this class and never rendered into a page.
  def self.configured?
    ENV['MONO_CRM_API_URL'].present? && ENV['MONO_CRM_LOOKUP_SECRET'].present?
  end

  def initialize
    raise NotConfigured, 'MONO_CRM_API_URL and MONO_CRM_LOOKUP_SECRET must be set' unless self.class.configured?

    @base_url = ENV.fetch('MONO_CRM_API_URL').delete_suffix('/')
    @secret = ENV.fetch('MONO_CRM_LOOKUP_SECRET')
  end

  # The values the backoffice shows as «Запросив» and «Перший депозит»: `inviter_id` is the inviter's ClubGG player id or
  # `AGENT: <id>`, `first_deposit` is the earliest successful deposit (`at`, `amount`, `currency`, `usd`). Each is nil when
  # the player has none, and both are when the inbox belongs to no club of mono-crm.
  def find(telegram_id:, account_id:, inbox_id:)
    response = HTTParty.get(
      "#{@base_url}#{PATH}/#{telegram_id}",
      query: { account_id: account_id, inbox_id: inbox_id },
      headers: { 'Accept' => 'application/json', 'x-mono-crm-secret' => @secret },
      open_timeout: OPEN_TIMEOUT, read_timeout: READ_TIMEOUT
    )
    body = response.parsed_response
    return body.slice('inviter_id', 'first_deposit') if response.success? && body.is_a?(Hash)

    raise Error, "mono-crm client summary answered #{response.code}"
  rescue *NETWORK_ERRORS => e
    raise Error, "mono-crm client summary failed: #{e.class.name}"
  end
end
