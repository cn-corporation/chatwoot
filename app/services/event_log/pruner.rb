# Deletes event log rows past the retention window and records, per account, the newest pruned (txid, id) so
# readers can tell when a cursor fell behind deleted rows. Runs at most once per THROTTLE in a process, only in
# the session that wins this database's advisory lock LOCK_KEY, and deletes at most MAX_BATCHES batches per run.
# Batches are taken oldest first along the (created_at, id) index, so each one is an index range scan that stops at
# the cutoff or after BATCH_SIZE rows, whatever the table statistics say.
# Rows and marks at or above the current snapshot xmax (left by a restore into a new cluster) never become marks
# and are overwritten, so marks keep moving forward with this database's own transaction ids.
class EventLog::Pruner
  RETENTION = 72.hours
  THROTTLE = 60.seconds
  BATCH_SIZE = 5_000
  MAX_BATCHES = 10
  LOCK_KEY = 727_001
  DELETE_BATCH = <<~SQL.squish.freeze
    WITH doomed AS (
      SELECT id FROM cw_events WHERE created_at < :cutoff ORDER BY created_at, id LIMIT :batch_size
    ), deleted AS (
      DELETE FROM cw_events WHERE id IN (SELECT id FROM doomed) RETURNING account_id, txid, id
    ), xmax AS (
      SELECT pg_snapshot_xmax(pg_current_snapshot())::text::bigint AS txid
    ), marks AS (
      SELECT DISTINCT ON (account_id) account_id, deleted.txid, id FROM deleted, xmax
      WHERE deleted.txid < xmax.txid ORDER BY account_id, deleted.txid DESC, id DESC
    ), upserted AS (
      INSERT INTO cw_event_prune_marks (account_id, txid, event_id, updated_at)
      SELECT account_id, txid, id, now() FROM marks
      ON CONFLICT (account_id) DO UPDATE SET txid = EXCLUDED.txid, event_id = EXCLUDED.event_id, updated_at = EXCLUDED.updated_at
      WHERE (cw_event_prune_marks.txid, cw_event_prune_marks.event_id) < (EXCLUDED.txid, EXCLUDED.event_id)
         OR cw_event_prune_marks.txid >= (SELECT txid FROM xmax)
    )
    SELECT count(*) FROM deleted
  SQL

  @mutex = Mutex.new
  @last_run_at = nil

  class << self
    # Never prunes inside an open transaction: the batches must commit on their own and the session lock must not
    # outlive a caller's rollback, so such a call returns 0 without taking the lock.
    #
    # @param now [Time] reference time for the retention window and the throttle
    # @return [Integer] rows deleted (at most BATCH_SIZE * MAX_BATCHES); 0 when throttled, inside an open transaction,
    #   or when another session holds the prune lock
    def call(now: Time.current)
      return 0 unless claim_run(now)

      CwEvent.connection_pool.with_connection do |connection|
        connection.uncached { prune(connection, now - RETENTION) }
      end
    end

    # Forgets the last run so the next call is not throttled. Used by specs.
    def reset!
      @mutex.synchronize { @last_run_at = nil }
    end

    private

    def claim_run(now)
      @mutex.synchronize do
        next false if @last_run_at && now < @last_run_at + THROTTLE

        @last_run_at = now
        true
      end
    end

    def prune(connection, cutoff)
      return 0 if connection.transaction_open?
      return 0 unless connection.select_value("SELECT pg_try_advisory_lock(#{LOCK_KEY})")

      begin
        delete_batches(connection, CwEvent.sanitize_sql_array([DELETE_BATCH, { cutoff: cutoff, batch_size: BATCH_SIZE }]))
      ensure
        release_lock(connection)
      end
    end

    # A failed unlock is logged instead of raised so it cannot mask the original error, and the session is closed so
    # the server drops the lock with it.
    def release_lock(connection)
      connection.select_value("SELECT pg_advisory_unlock(#{LOCK_KEY})")
    rescue StandardError => e
      Rails.logger.error("EventLog::Pruner could not release advisory lock #{LOCK_KEY}: #{e.class}: #{e.message}")
      connection.disconnect!
    end

    def delete_batches(connection, sql)
      deleted = 0
      MAX_BATCHES.times do
        batch = connection.exec_query(sql).rows.first.first
        deleted += batch
        break if batch < BATCH_SIZE
      end
      deleted
    end
  end
end
