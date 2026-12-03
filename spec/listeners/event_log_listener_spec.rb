require 'rails_helper'

describe EventLogListener do
  let!(:account) { create(:account) }
  let!(:inbox) { create(:inbox, account: account) }
  let!(:agent) { create(:user, account: account, role: :agent) }
  let!(:conversation) { create(:conversation, account: account, inbox: inbox) }

  before do
    create(:inbox_member, inbox: inbox, user: agent)
    CwEvent.where(kind: 'typing').delete_all
  end

  def dispatch(event_name, user, extra = {})
    Rails.configuration.dispatcher.dispatch(event_name, Time.zone.now, { conversation: conversation, user: user }.merge(extra))
  end

  def typing_rows
    CwEvent.where(kind: 'typing').order(:id)
  end

  it 'is subscribed last on the sync dispatcher' do
    expect(SyncDispatcher.new.listeners.last).to eq(described_class.instance)
  end

  describe 'typing on with an agent' do
    it 'writes an insert row with the user id' do
      dispatch(Events::Types::CONVERSATION_TYPING_ON, agent, is_private: false)

      row = typing_rows.last
      expect(row).to have_attributes(
        account_id: account.id, kind: 'typing', op: 'I', user_id: agent.id, record_id: nil,
        conversation_id: conversation.id, conversation_display_id: conversation.display_id,
        inbox_id: inbox.id, changed_columns: nil
      )
      expect(row.txid).to be_present
      expect(row.created_at).to be_present
    end

    it 'marks private typing in changed_columns' do
      dispatch(Events::Types::CONVERSATION_TYPING_ON, agent, is_private: true)

      expect(typing_rows.last.changed_columns).to eq(['private'])
    end
  end

  describe 'typing off' do
    it 'writes a delete row' do
      dispatch(Events::Types::CONVERSATION_TYPING_OFF, agent, is_private: false)

      expect(typing_rows.last).to have_attributes(op: 'D', user_id: agent.id)
    end
  end

  describe 'typing with a contact' do
    it 'writes the contact id as record_id and no user id' do
      contact = conversation.contact
      dispatch(Events::Types::CONVERSATION_TYPING_ON, contact)

      expect(typing_rows.last).to have_attributes(op: 'I', record_id: contact.id, user_id: nil, changed_columns: nil)
    end
  end

  describe 'typing with another performer' do
    it 'writes nothing for an agent bot' do
      event = Events::Base.new(Events::Types::CONVERSATION_TYPING_ON, Time.zone.now, conversation: conversation, user: create(:agent_bot))

      expect { described_class.instance.conversation_typing_on(event) }.not_to change(CwEvent.where(kind: 'typing'), :count)
    end
  end

  describe 'when the insert fails' do
    it 'does not raise and still notifies the other listeners' do
      allow(CwEvent).to receive(:insert!).and_raise(ActiveRecord::StatementInvalid, 'boom')
      allow(Rails.logger).to receive(:warn)
      expect(ActionCableBroadcastJob).to receive(:perform_later).at_least(:once)

      expect { dispatch(Events::Types::CONVERSATION_TYPING_ON, agent, is_private: false) }.not_to raise_error
      expect(Rails.logger).to have_received(:warn).with(/EventLogListener.*ActiveRecord::StatementInvalid.*boom/)
    end
  end
end
