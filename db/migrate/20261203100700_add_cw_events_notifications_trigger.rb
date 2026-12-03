# rubocop:disable Metrics/MethodLength, Rails/SquishedSQLHeredocs
class AddCwEventsNotificationsTrigger < ActiveRecord::Migration[7.1]
  def up
    execute "SET LOCAL lock_timeout = '5s'"

    create_trigger('cw_events_notifications_tr', compatibility: 1)
      .on('notifications').after(:insert, :update, :delete).for_each(:row)
      .declare('r notifications; changed_cols varchar[];') do
      <<~SQL
        IF TG_OP = 'DELETE' THEN
          r := OLD;
        ELSE
          r := NEW;
        END IF;
        IF TG_OP = 'UPDATE' THEN
          SELECT array_agg(n.key ORDER BY n.key) INTO changed_cols
          FROM jsonb_each(to_jsonb(NEW)) n
          LEFT JOIN jsonb_each(to_jsonb(OLD)) o ON o.key = n.key
          WHERE n.key <> 'updated_at' AND n.value IS DISTINCT FROM o.value;
          IF changed_cols IS NULL THEN
            RETURN NULL;
          END IF;
        END IF;
        INSERT INTO cw_events (account_id, kind, op, record_id, conversation_id, conversation_display_id, inbox_id, user_id, changed_columns)
        VALUES (r.account_id, 'notification', left(TG_OP, 1), r.id, NULL, NULL, NULL, r.user_id, changed_cols);
      SQL
    end
  end

  def down
    execute "SET LOCAL lock_timeout = '5s'"

    drop_trigger('cw_events_notifications_tr', 'notifications')
  end
end
# rubocop:enable Metrics/MethodLength, Rails/SquishedSQLHeredocs
