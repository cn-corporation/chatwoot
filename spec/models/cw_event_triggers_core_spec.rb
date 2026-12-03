require 'rails_helper'

RSpec.describe 'cw_events core triggers' do # rubocop:disable RSpec/DescribeClass
  let(:account) { create(:account) }
  let(:conversation) { create(:conversation, account: account) }

  it 'logs a message insert with the conversation display id and no content' do
    message = create(:message, conversation: conversation, account: account, content: 'secret text')
    row = CwEvent.where(kind: 'message', record_id: message.id).sole
    expect(row.attributes.slice('op', 'account_id', 'conversation_id', 'conversation_display_id', 'inbox_id'))
      .to eq('op' => 'I', 'account_id' => account.id, 'conversation_id' => conversation.id,
             'conversation_display_id' => conversation.display_id, 'inbox_id' => conversation.inbox_id)
    expect(row.attributes.values.map(&:to_s).join).not_to include('secret text')
  end

  it 'logs update_column writes with the changed column names' do
    conversation.update_column(:agent_last_seen_at, Time.current) # rubocop:disable Rails/SkipsModelValidations
    row = CwEvent.where(kind: 'conversation', record_id: conversation.id, op: 'U').last
    expect(row.changed_columns).to eq(['agent_last_seen_at'])
  end

  it 'lists exactly the changed columns for a multi-column update, sorted by column name' do
    conversation.update_columns(priority: Conversation.priorities[:high], snoozed_until: 1.day.from_now, custom_attributes: { 'a' => 1 }) # rubocop:disable Rails/SkipsModelValidations
    row = CwEvent.where(kind: 'conversation', record_id: conversation.id, op: 'U').last
    expect(row.changed_columns).to eq(%w[custom_attributes priority snoozed_until])
  end

  describe 'conversation updates through raw SQL' do
    let(:connection) { ActiveRecord::Base.connection }

    before { conversation }

    after { Conversation.reset_column_information }

    def logged_change(assignments)
      before_id = CwEvent.maximum(:id).to_i
      connection.execute("UPDATE conversations SET #{assignments} WHERE id = #{conversation.id}")
      CwEvent.where(kind: 'conversation', op: 'U').where('id > ?', before_id).sole.changed_columns
    end

    def new_value_sql(column)
      return retention_session_id.to_s if column.name == 'active_retention_session_id'

      case column.type
      when :integer then "COALESCE(#{column.name}, 0) + 1000000"
      when :datetime then "COALESCE(#{column.name}, now()) + interval '1 day'"
      when :jsonb then "COALESCE(#{column.name}, '{}') || '{\"cw_probe\": 1}'"
      when :uuid then 'gen_random_uuid()'
      else "COALESCE(#{column.name}, '') || 'x'"
      end
    end

    def retention_session_id
      connection.select_value(<<~SQL.squish)
        INSERT INTO retention_sessions (account_id, conversation_id, created_at, updated_at)
        VALUES (#{account.id}, #{conversation.id}, now(), now()) RETURNING id
      SQL
    end

    %w[
      id account_id inbox_id status assignee_id created_at contact_id display_id contact_last_seen_at agent_last_seen_at
      additional_attributes contact_inbox_id uuid identifier last_activity_at team_id campaign_id snoozed_until custom_attributes
      assignee_last_seen_at first_reply_created_at priority sla_policy_id waiting_since cached_label_list resolution_reason
      assignee_agent_bot_id active_retention_session_id workflow_epoch retention_archived_at support_started_at
    ].each do |name|
      it "lists only #{name} when only #{name} changes" do
        column = Conversation.columns_hash.fetch(name)

        expect(logged_change("#{name} = #{new_value_sql(column)}")).to eq([name])
      end
    end

    it 'skips an update that only changes updated_at' do
      expect { connection.execute("UPDATE conversations SET updated_at = now() + interval '1 hour' WHERE id = #{conversation.id}") }
        .not_to(change { CwEvent.where(kind: 'conversation', op: 'U').count })
    end

    it 'skips an update that writes the same values' do
      expect { connection.execute("UPDATE conversations SET priority = priority, status = status WHERE id = #{conversation.id}") }
        .not_to(change { CwEvent.where(kind: 'conversation', op: 'U').count })
    end

    it 'keeps logging after a conversations column is dropped' do
      logged_change('priority = 7')
      connection.execute('ALTER TABLE conversations DROP COLUMN snoozed_until')

      expect(logged_change('priority = 8')).to eq(['priority'])
    end

    it 'keeps logging after a conversations column is renamed and lists it under its new name' do
      logged_change('priority = 7')
      connection.execute('ALTER TABLE conversations RENAME COLUMN waiting_since TO cw_probe_waiting_since')

      expect(logged_change('priority = 8')).to eq(['priority'])
      expect(logged_change("cw_probe_waiting_since = now() + interval '1 day'")).to eq(['cw_probe_waiting_since'])
    end

    it 'lists a column added after the trigger was created' do
      connection.execute('ALTER TABLE conversations ADD COLUMN cw_probe integer')

      expect(logged_change('cw_probe = 1')).to eq(['cw_probe'])
    end
  end

  it 'skips updates that only touch updated_at' do
    conversation
    expect { conversation.touch }.not_to(change { CwEvent.where(kind: 'conversation', op: 'U').count }) # rubocop:disable Rails/SkipsModelValidations
  end

  it 'logs one row per record for update_all' do
    others = create_list(:conversation, 2, account: account)
    ids = [conversation.id, *others.map(&:id)]
    expect { Conversation.where(id: ids).update_all(priority: Conversation.priorities[:high]) } # rubocop:disable Rails/SkipsModelValidations
      .to change { CwEvent.where(kind: 'conversation', op: 'U', record_id: ids).count }.by(3)
  end

  it 'keeps the display id on delete events' do
    display_id = conversation.display_id
    conversation.destroy!
    row = CwEvent.where(kind: 'conversation', op: 'D', record_id: conversation.id).sole
    expect(row.conversation_display_id).to eq(display_id)
  end

  it 'logs attachments against their conversation' do
    message = create(:message, conversation: conversation, account: account)
    attachment = message.attachments.create!(account_id: account.id, file_type: :image,
                                             file: Rack::Test::UploadedFile.new('spec/assets/avatar.png', 'image/png'))
    row = CwEvent.where(kind: 'attachment', record_id: attachment.id).sole
    expect(row.conversation_display_id).to eq(conversation.display_id)
  end

  it 'stamps rows with the transaction id of the writing transaction' do
    conversation
    xid = ActiveRecord::Base.connection.select_value('SELECT pg_current_xact_id()::text::bigint')
    expect(CwEvent.where(kind: 'conversation', record_id: conversation.id).sole.txid).to eq(xid)
  end

  it 'logs message updates without changed column names' do
    message = create(:message, conversation: conversation, account: account)
    message.update_column(:status, Message.statuses[:read]) # rubocop:disable Rails/SkipsModelValidations
    row = CwEvent.where(kind: 'message', record_id: message.id, op: 'U').sole
    expect(row.changed_columns).to be_nil
  end

  it 'logs message updates that only change content_attributes' do
    message = create(:message, conversation: conversation, account: account)
    message.update_column(:content_attributes, { 'deleted' => true }) # rubocop:disable Rails/SkipsModelValidations
    expect(CwEvent.where(kind: 'message', record_id: message.id, op: 'U').count).to eq(1)
  end

  it 'logs message updates that only touch updated_at because the trigger no longer compares columns' do
    message = create(:message, conversation: conversation, account: account)
    expect { message.touch }.to change { CwEvent.where(kind: 'message', record_id: message.id, op: 'U').count }.by(1) # rubocop:disable Rails/SkipsModelValidations
  end

  it 'logs message deletes' do
    message = create(:message, conversation: conversation, account: account)
    message.destroy!
    row = CwEvent.where(kind: 'message', record_id: message.id, op: 'D').sole
    expect(row.conversation_display_id).to eq(conversation.display_id)
  end

  context 'with an attachment' do
    let(:message) { create(:message, conversation: conversation, account: account) }
    let(:attachment) do
      message.attachments.create!(account_id: account.id, file_type: :image,
                                  file: Rack::Test::UploadedFile.new('spec/assets/avatar.png', 'image/png'))
    end

    it 'logs attachment deletes' do
      attachment.destroy!
      expect(CwEvent.where(kind: 'attachment', record_id: attachment.id, op: 'D').sole.conversation_id).to eq(conversation.id)
    end

    it 'keeps the conversation and inbox ids when the conversation row is already gone' do
      attachment
      Conversation.where(id: conversation.id).delete_all
      attachment.destroy!
      row = CwEvent.where(kind: 'attachment', record_id: attachment.id, op: 'D').sole
      expect(row.attributes.slice('conversation_id', 'inbox_id', 'conversation_display_id'))
        .to eq('conversation_id' => conversation.id, 'inbox_id' => conversation.inbox_id, 'conversation_display_id' => nil)
    end
  end
end
