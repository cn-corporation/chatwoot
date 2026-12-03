# rubocop:disable Rails/SquishedSQLHeredocs
class AddCwEventsAgentTokensTrigger < ActiveRecord::Migration[7.1]
  def up
    execute "SET LOCAL lock_timeout = '5s'"

    create_trigger('cw_events_agent_tokens_tr', compatibility: 1)
      .on('access_tokens').after(:update).for_each(:row)
      .where("NEW.owner_type = 'User' AND OLD.token IS DISTINCT FROM NEW.token") do
      <<~SQL
        INSERT INTO cw_events (account_id, kind, op, record_id, user_id, changed_columns)
        SELECT au.account_id, 'agent_token_revoked', 'U', NEW.id, NEW.owner_id, ARRAY['token']::varchar[]
        FROM account_users au
        WHERE au.user_id = NEW.owner_id AND au.account_id IS NOT NULL;
      SQL
    end
  end

  def down
    execute "SET LOCAL lock_timeout = '5s'"

    drop_trigger('cw_events_agent_tokens_tr', 'access_tokens')
  end
end
# rubocop:enable Rails/SquishedSQLHeredocs
