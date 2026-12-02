class AddConversationCreatedAtIndexToMessages < ActiveRecord::Migration[7.1]
  disable_ddl_transaction!

  INDEX_NAME = 'index_messages_on_conversation_id_and_created_at'.freeze

  def up
    execute 'SET statement_timeout = 0'
    remove_index :messages, name: INDEX_NAME, algorithm: :concurrently if invalid_index?
    add_index :messages, [:conversation_id, :created_at], name: INDEX_NAME, algorithm: :concurrently, if_not_exists: true
  end

  def down
    remove_index :messages, name: INDEX_NAME, algorithm: :concurrently, if_exists: true
  end

  private

  # True when a previous concurrent build left an INVALID index with this name behind.
  def invalid_index?
    select_value("SELECT NOT indisvalid FROM pg_index WHERE indexrelid = to_regclass('#{INDEX_NAME}')") == true
  end
end
