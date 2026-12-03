# rubocop:disable Metrics/MethodLength, Rails/SquishedSQLHeredocs
# Logs every conversations write to cw_events. On UPDATE, changed_columns are the keys whose values differ between
# to_jsonb(NEW) and to_jsonb(OLD), excluding updated_at, sorted by column name; an update that changes nothing else is
# skipped. No column is named in the diff, so dropping or renaming a conversations column cannot break the trigger
# (plpgsql does not track such dependencies) and a column added later emits events too.
class AddCwEventsConversationsTrigger < ActiveRecord::Migration[7.1]
  def up
    execute "SET LOCAL lock_timeout = '5s'"

    create_trigger('cw_events_conversations_tr', compatibility: 1)
      .on('conversations').after(:insert, :update, :delete).for_each(:row)
      .declare('r conversations; old_row jsonb; changed_cols varchar[];') do
      <<~SQL
        IF TG_OP = 'DELETE' THEN
          r := OLD;
        ELSE
          r := NEW;
        END IF;
        IF TG_OP = 'UPDATE' THEN
          old_row := to_jsonb(OLD);
          SELECT array_agg(n.key ORDER BY n.key) INTO changed_cols
          FROM jsonb_each(to_jsonb(NEW)) n
          WHERE n.key <> 'updated_at' AND n.value IS DISTINCT FROM old_row -> n.key;
          IF changed_cols IS NULL THEN
            RETURN NULL;
          END IF;
        END IF;
        INSERT INTO cw_events (account_id, kind, op, record_id, conversation_id, conversation_display_id, inbox_id, changed_columns)
        VALUES (r.account_id, 'conversation', left(TG_OP, 1), r.id, r.id, r.display_id, r.inbox_id, changed_cols);
      SQL
    end
  end

  def down
    execute "SET LOCAL lock_timeout = '5s'"

    drop_trigger('cw_events_conversations_tr', 'conversations')
  end
end
# rubocop:enable Metrics/MethodLength, Rails/SquishedSQLHeredocs
