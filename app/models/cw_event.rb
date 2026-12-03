# == Schema Information
#
# Table name: cw_events
#
#  id                      :bigint           not null, primary key
#  changed_columns         :string           is an Array
#  created_at              :datetime         not null
#  kind                    :string           not null
#  op                      :string(1)        not null
#  txid                    :bigint           not null
#  account_id              :bigint           not null
#  conversation_display_id :integer
#  conversation_id         :bigint
#  inbox_id                :bigint
#  record_id               :bigint
#  user_id                 :bigint
#
# Indexes
#
#  index_cw_events_on_account_id_and_txid_and_id  (account_id,txid,id)
#  index_cw_events_on_created_at_and_id           (created_at,id)
#
class CwEvent < ApplicationRecord
end
