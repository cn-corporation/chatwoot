namespace :event_log do
  desc 'After restoring the database: empty the event log and expire every existing consumer cursor. Stop the app and Sidekiq first.'
  task reset_after_restore: :environment do
    puts 'event_log:reset_after_restore: the app (web) and Sidekiq must be stopped while this runs. Start them again when it has finished.'
    ActiveRecord::Base.transaction do
      connection = ActiveRecord::Base.connection
      connection.execute('TRUNCATE cw_events, cw_event_prune_marks')
      marked = connection.exec_update(<<~SQL.squish)
        INSERT INTO cw_event_prune_marks (account_id, txid, event_id, updated_at)
        SELECT id, pg_current_xact_id()::text::bigint, #{EventLog::Cursor::BIGINT_MAX}, now() FROM accounts
      SQL
      puts "Event log emptied and #{marked} accounts marked as pruned through this transaction: every existing cursor now gets " \
           '410 cursor_expired and its consumer resyncs from the head.'
    end
  end
end
