# rubocop:disable Rails/SquishedSQLHeredocs
class AddCwEventsMessagesTrigger < ActiveRecord::Migration[7.1]
  def up
    execute "SET LOCAL lock_timeout = '5s'"

    create_trigger('cw_events_messages_tr', compatibility: 1)
      .on('messages').after(:insert, :update, :delete).for_each(:row)
      .declare('r messages; display_id_value integer;') do
      <<~SQL
        IF TG_OP = 'DELETE' THEN
          r := OLD;
        ELSE
          r := NEW;
        END IF;
        SELECT display_id INTO display_id_value FROM conversations WHERE id = r.conversation_id;
        INSERT INTO cw_events (account_id, kind, op, record_id, conversation_id, conversation_display_id, inbox_id, changed_columns)
        VALUES (r.account_id, 'message', left(TG_OP, 1), r.id, r.conversation_id, display_id_value, r.inbox_id, NULL);
      SQL
    end
  end

  def down
    execute "SET LOCAL lock_timeout = '5s'"

    drop_trigger('cw_events_messages_tr', 'messages')
  end
end
# rubocop:enable Rails/SquishedSQLHeredocs
