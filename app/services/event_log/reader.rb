# Reads one account's event log in commit-safe (txid, id) order. Each read runs in one REPEATABLE READ snapshot
# and returns only rows below a visibility bound that no transaction of this database still in progress can
# write under, so a row whose transaction commits late can never fall behind a cursor that was already handed out.
class EventLog::Reader
  class Expired < StandardError; end

  XID_SPACE = 2**32
  SNAPSHOT = <<~SQL.squish.freeze
    SELECT pg_snapshot_xmax(s)::text::bigint, ARRAY(SELECT x::text::bigint FROM pg_snapshot_xip(s) x)
    FROM pg_current_snapshot() s
  SQL
  ACTIVITY = <<~SQL.squish.freeze
    SELECT backend_xid::text::bigint, datname = current_database(), (EXTRACT(EPOCH FROM now() - xact_start) * 1000)::bigint
    FROM pg_stat_activity
    WHERE backend_xid IS NOT NULL AND pid <> pg_backend_pid()
  SQL

  # Every in-progress xid of the snapshot may still write cw_events unless pg_stat_activity positively places it
  # in another database; an xid that is missing there (ended since the snapshot, prepared, hidden) counts as local.
  # backend_xid is a 32-bit xid, so snapshot xid8 values are matched on their low 32 bits.
  #
  # @param xmax [Integer] pg_snapshot_xmax of the snapshot
  # @param xip [Array<Integer>] pg_snapshot_xip of the snapshot (xid8 values)
  # @param activity [Array<Array>] rows of [backend_xid, same database (true/false/nil), transaction age ms]
  # @return [Array(Integer, Integer)] exclusive txid bound, and the age in ms of the oldest local in-progress xid that
  #   lowers it and is found in pg_stat_activity (0 when nothing holds the stream back or the holder is not visible there)
  def self.horizon(xmax:, xip:, activity:)
    by_xid = activity.index_by(&:first)
    local = xip.reject { |xid| by_xid.dig(xid % XID_SPACE, 1) == false }
    [[xmax, *local].min, local.filter_map { |xid| by_xid.dig(xid % XID_SPACE, 2) }.max || 0]
  end

  def initialize(account_id:)
    @account_id = account_id
  end

  # Must not be called inside an open transaction: the read opens its own REPEATABLE READ transaction.
  # Positions and prune marks at or above the snapshot's xmax cannot have been issued by this database (for example
  # after a logical restore into a new cluster): such a cursor raises Expired and such a mark is ignored.
  #
  # @param cursor [String, nil] cursor from a previous page; nil returns the current head and no events
  # @param limit [Integer] maximum number of events in the page
  # @return [EventLog::Page]
  # @raise [EventLog::Cursor::Invalid] when the cursor cannot be decoded
  # @raise [EventLog::Reader::Expired] when rows after the cursor have been pruned or the cursor is from the future
  def read(cursor:, limit:)
    position = EventLog::Cursor.decode(cursor) unless cursor.nil?
    CwEvent.uncached do
      CwEvent.transaction(isolation: :repeatable_read) do
        xmax, bound, lag_ms = current_horizon
        events, position, has_more = position ? page_after(position, limit, xmax, bound) : [[], head(bound), false]
        EventLog::Page.new(events: events, cursor: EventLog::Cursor.encode(txid: position[0], id: position[1]),
                           has_more: has_more, oldest_open_tx_age_ms: lag_ms)
      end
    end
  end

  private

  def current_horizon
    xmax, xip = CwEvent.connection.select_all(SNAPSHOT).cast_values.first
    [xmax, *self.class.horizon(xmax: xmax, xip: xip, activity: CwEvent.connection.select_rows(ACTIVITY))]
  end

  def page_after(position, limit, xmax, bound)
    mark = prune_mark(below: xmax)
    raise Expired if position[0] >= xmax || (mark && (position <=> mark).negative?)

    rows = visible(bound).where('(txid, id) > (:txid, :id)', txid: position[0], id: position[1]).order(:txid, :id).limit(limit + 1).to_a
    events = rows.first(limit)
    [events.map { |event| serialize(event) }, events.empty? ? position : [events.last.txid, events.last.id], rows.size > limit]
  end

  def head(bound)
    [visible(bound).order(txid: :desc, id: :desc).pick(:txid, :id), prune_mark(below: bound)].compact.max || [0, 0]
  end

  def visible(bound)
    CwEvent.where(account_id: @account_id).where('txid < ?', bound)
  end

  def prune_mark(below:)
    CwEvent.connection.select_rows(
      CwEvent.sanitize_sql_array(['SELECT txid, event_id FROM cw_event_prune_marks WHERE account_id = ? AND txid < ?', @account_id, below])
    ).first
  end

  def serialize(event)
    {
      id: event.id, kind: event.kind, op: event.op, record_id: event.record_id, conversation_id: event.conversation_display_id,
      inbox_id: event.inbox_id, user_id: event.user_id, changed: event.changed_columns, at: event.created_at.utc.iso8601(3)
    }
  end
end
