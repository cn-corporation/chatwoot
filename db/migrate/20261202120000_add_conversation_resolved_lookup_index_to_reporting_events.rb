class AddConversationResolvedLookupIndexToReportingEvents < ActiveRecord::Migration[7.1]
  disable_ddl_transaction!

  INDEX_NAME = 'index_reporting_events_on_conv_name_end_time'.freeze

  def up
    execute 'SET statement_timeout = 0'
    remove_index :reporting_events, name: INDEX_NAME, algorithm: :concurrently if invalid_index?
    add_index :reporting_events, [:conversation_id, :name, :event_end_time], name: INDEX_NAME, algorithm: :concurrently, if_not_exists: true
  end

  def down
    remove_index :reporting_events, name: INDEX_NAME, algorithm: :concurrently, if_exists: true
  end

  private

  # True when a previous concurrent build left an INVALID index with this name behind.
  def invalid_index?
    select_value("SELECT NOT indisvalid FROM pg_index WHERE indexrelid = to_regclass('#{INDEX_NAME}')") == true
  end
end
