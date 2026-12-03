# rubocop:disable Metrics/MethodLength, Rails/SquishedSQLHeredocs
class AddCwEventsLabelsTrigger < ActiveRecord::Migration[7.1]
  def up
    execute "SET LOCAL lock_timeout = '5s'"

    create_trigger('cw_events_labels_tr', compatibility: 1)
      .on('taggings').after(:insert, :update, :delete).for_each(:row)
      .declare('r taggings; changed_cols varchar[]; account_id_value bigint; display_id_value integer; inbox_id_value bigint;') do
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
        IF r.taggable_type IS DISTINCT FROM 'Conversation' THEN
          RETURN NULL;
        END IF;
        SELECT account_id, display_id, inbox_id INTO account_id_value, display_id_value, inbox_id_value
        FROM conversations WHERE id = r.taggable_id;
        IF account_id_value IS NULL THEN
          RETURN NULL;
        END IF;
        INSERT INTO cw_events (account_id, kind, op, record_id, conversation_id, conversation_display_id, inbox_id, user_id, changed_columns)
        VALUES (account_id_value, 'label', left(TG_OP, 1), r.id, r.taggable_id, display_id_value, inbox_id_value, NULL, changed_cols);
      SQL
    end
  end

  def down
    execute "SET LOCAL lock_timeout = '5s'"

    drop_trigger('cw_events_labels_tr', 'taggings')
  end
end
# rubocop:enable Metrics/MethodLength, Rails/SquishedSQLHeredocs
