class CreateCwEvents < ActiveRecord::Migration[7.1]
  def change
    create_table :cw_events do |t|
      t.bigint :txid, null: false, default: -> { 'pg_current_xact_id()::text::bigint' }
      t.bigint :account_id, null: false
      t.string :kind, null: false
      t.string :op, limit: 1, null: false
      t.bigint :record_id
      t.bigint :conversation_id
      t.integer :conversation_display_id
      t.bigint :inbox_id
      t.bigint :user_id
      t.string :changed_columns, array: true
      t.datetime :created_at, null: false, default: -> { 'now()' }
    end

    add_index :cw_events, %i[account_id txid id]
    add_index :cw_events, %i[created_at id]
  end
end
