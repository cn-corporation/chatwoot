# rubocop:disable Metrics/MethodLength, Rails/SquishedSQLHeredocs
class AddCwEventsAttachmentsTrigger < ActiveRecord::Migration[7.1]
  def up
    execute "SET LOCAL lock_timeout = '5s'"

    create_trigger('cw_events_attachments_tr', compatibility: 1)
      .on('attachments').after(:insert, :update, :delete).for_each(:row)
      .declare('r attachments; changed_cols varchar[]; conv_id bigint; display_id_value integer; conv_inbox_id bigint;') do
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
        SELECT m.conversation_id, c.display_id, m.inbox_id INTO conv_id, display_id_value, conv_inbox_id
        FROM messages m LEFT JOIN conversations c ON c.id = m.conversation_id
        WHERE m.id = r.message_id;
        INSERT INTO cw_events (account_id, kind, op, record_id, conversation_id, conversation_display_id, inbox_id, changed_columns)
        VALUES (r.account_id, 'attachment', left(TG_OP, 1), r.id, conv_id, display_id_value, conv_inbox_id, changed_cols);
      SQL
    end
  end

  def down
    execute "SET LOCAL lock_timeout = '5s'"

    drop_trigger('cw_events_attachments_tr', 'attachments')
  end
end
# rubocop:enable Metrics/MethodLength, Rails/SquishedSQLHeredocs
