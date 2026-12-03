class CreateCwEventPruneMarks < ActiveRecord::Migration[7.1]
  def change
    create_table :cw_event_prune_marks, primary_key: :account_id, id: :bigint, default: nil do |t|
      t.bigint :txid, null: false
      t.bigint :event_id, null: false
      t.datetime :updated_at, null: false
    end
  end
end
