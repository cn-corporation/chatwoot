# One page of an account's event stream: serialized events, the cursor to resume from, whether more rows are
# already readable, and oldest_open_tx_age_ms: the age of the oldest transaction of this database that is in the
# read snapshot's in-progress list and lowers the visibility bound. It is 0 when nothing holds the stream back;
# prepared transactions and holders not visible in pg_stat_activity also report 0 while still holding it back.
EventLog::Page = Struct.new(:events, :cursor, :has_more, :oldest_open_tx_age_ms, keyword_init: true)
