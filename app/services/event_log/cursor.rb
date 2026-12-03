# Opaque event-stream position: URL-safe base64 (no padding) of "v1:<txid>:<id>".
module EventLog::Cursor
  class Invalid < StandardError; end

  FORMAT = /\Av1:(\d{1,19}):(\d{1,19})\z/
  BIGINT_MAX = (2**63) - 1

  module_function

  # @param txid [Integer] transaction id of the last delivered row
  # @param id [Integer] cw_events id of the last delivered row
  # @return [String]
  def encode(txid:, id:)
    Base64.urlsafe_encode64("v1:#{txid}:#{id}", padding: false)
  end

  # @param str [String, nil] a cursor produced by {encode}
  # @return [Array(Integer, Integer)] txid and id
  # @raise [Invalid] when the value is not a v1 cursor of two non-negative bigints
  def decode(str)
    match = FORMAT.match(Base64.urlsafe_decode64(str.to_s))
    raise Invalid unless match

    position = match.captures.map(&:to_i)
    raise Invalid if position.any? { |value| value > BIGINT_MAX }

    position
  rescue ArgumentError
    raise Invalid
  end
end
