# Per-conversation advisory lock shared by channel deliveries, workflow transitions (retention entry, completion) and
# retention message edits and deletions.
module Conversations::DeliveryLock
  NAMESPACE = 727_002

  module_function

  # Runs the block holding the conversation's session-level lock; waits while another delivery or an uncommitted
  # transition or mutation holds it (bounded by statement_timeout). Takes no row lock and opens no transaction. The lock
  # is requested inside the protected region, so an interrupt that lands while it is being granted cannot leave it on a
  # pooled connection.
  def hold(conversation_id)
    connection = ActiveRecord::Base.connection
    id = Integer(conversation_id)
    begin
      query(connection, "SELECT 1 FROM pg_advisory_lock(#{NAMESPACE}, #{id})")
      yield
    ensure
      release(connection, id)
    end
  end

  # For a transition or a retention message mutation, inside the transaction holding the conversation row lock: false
  # while a delivery is in flight; otherwise the lock stays held until that transaction ends.
  def claim_for_transition(conversation_id)
    query(ActiveRecord::Base.connection, "SELECT pg_try_advisory_xact_lock(#{NAMESPACE}, #{Integer(conversation_id)})")
  end

  def query(connection, sql)
    connection.uncached { connection.select_value(sql) }
  end

  # Unlocks only if this session holds the lock, so it is a no-op after a lock request that failed or was interrupted
  # before it was granted; an interrupted request still pending on the server finishes first, because the driver drains
  # it before the next query. A failed unlock is logged instead of raised so it cannot mask the original error, and the
  # session is closed so the server drops the lock with it.
  def release(connection, id)
    query(connection, <<~SQL.squish)
      SELECT pg_advisory_unlock(#{NAMESPACE}, #{id}) FROM pg_locks
      WHERE locktype = 'advisory' AND pid = pg_backend_pid() AND granted AND classid = #{NAMESPACE} AND objid = #{id} AND objsubid = 2
    SQL
  rescue StandardError => e
    Rails.logger.error("DeliveryLock unlock failed for conversation #{id}: #{e.class}: #{e.message}")
    connection.disconnect!
  end
end
