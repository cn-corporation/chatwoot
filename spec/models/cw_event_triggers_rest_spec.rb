require 'rails_helper'

RSpec.describe 'cw_events visibility and housekeeping triggers' do # rubocop:disable RSpec/DescribeClass
  let(:account) { create(:account) }
  let(:inbox) { create(:inbox, account: account) }
  let(:user) { create(:user, account: account) }
  let(:conversation) { create(:conversation, account: account, inbox: inbox) }

  def insert_returning_id(table, columns, values)
    ActiveRecord::Base.connection.select_value("INSERT INTO #{table} (#{columns}) VALUES (#{values}) RETURNING id")
  end

  def event_for(kind, record_id, operation: 'I')
    CwEvent.where(kind: kind, record_id: record_id, op: operation).sole
  end

  it 'logs conversation participants against their conversation' do
    create(:inbox_member, inbox: inbox, user: user)
    participant = create(:conversation_participant, conversation: conversation, account: account, user: user)
    row = event_for('participant', participant.id)
    expect(row.attributes.slice('account_id', 'conversation_id', 'conversation_display_id', 'inbox_id', 'user_id'))
      .to eq('account_id' => account.id, 'conversation_id' => conversation.id, 'conversation_display_id' => conversation.display_id,
             'inbox_id' => inbox.id, 'user_id' => user.id)
  end

  it 'logs removal of a conversation participant' do
    create(:inbox_member, inbox: inbox, user: user)
    participant = create(:conversation_participant, conversation: conversation, account: account, user: user)
    participant.destroy!
    expect(event_for('participant', participant.id, operation: 'D').conversation_id).to eq(conversation.id)
  end

  it 'logs conversation labels' do
    conversation.update!(label_list: ['vip'])
    tagging = ActsAsTaggableOn::Tagging.find_by!(taggable_type: 'Conversation', taggable_id: conversation.id)
    row = event_for('label', tagging.id)
    expect(row.attributes.slice('account_id', 'conversation_id', 'conversation_display_id', 'inbox_id'))
      .to eq('account_id' => account.id, 'conversation_id' => conversation.id, 'conversation_display_id' => conversation.display_id,
             'inbox_id' => inbox.id)
  end

  it 'logs label removal' do
    conversation.update!(label_list: ['vip'])
    expect { conversation.update!(label_list: []) }
      .to change { CwEvent.where(kind: 'label', op: 'D', conversation_id: conversation.id).count }.by(1)
  end

  it 'ignores taggings on contacts' do
    contact = create(:contact, account: account)
    expect { contact.update!(label_list: ['vip']) }.not_to(change { CwEvent.where(kind: 'label').count })
  end

  it 'logs contacts' do
    contact = create(:contact, account: account)
    row = event_for('contact', contact.id)
    expect(row.attributes.slice('account_id', 'conversation_id', 'user_id'))
      .to eq('account_id' => account.id, 'conversation_id' => nil, 'user_id' => nil)
  end

  it 'logs contact updates with changed column names only' do
    contact = create(:contact, account: account)
    contact.update!(name: 'Someone Else')
    row = event_for('contact', contact.id, operation: 'U')
    expect(row.changed_columns).to eq(['name'])
  end

  it 'logs notifications with the recipient' do
    notification = create(:notification, account: account, user: user)
    row = event_for('notification', notification.id)
    expect(row.attributes.slice('account_id', 'user_id')).to eq('account_id' => account.id, 'user_id' => user.id)
  end

  it 'logs account users with the user' do
    account_user = user.account_users.sole
    row = event_for('account_user', account_user.id)
    expect(row.attributes.slice('account_id', 'user_id')).to eq('account_id' => account.id, 'user_id' => user.id)
  end

  it 'logs role changes of an account user' do
    account_user = user.account_users.sole
    account_user.update!(role: :administrator)
    expect(event_for('account_user', account_user.id, operation: 'U').changed_columns).to eq(['role'])
  end

  it 'logs inbox members with the inbox and user, resolving the account through the inbox' do
    member = create(:inbox_member, inbox: inbox, user: user)
    row = event_for('inbox_member', member.id)
    expect(row.attributes.slice('account_id', 'inbox_id', 'user_id')).to eq('account_id' => account.id, 'inbox_id' => inbox.id, 'user_id' => user.id)
  end

  it 'logs team members with the user, resolving the account through the team' do
    team = create(:team, account: account)
    member = create(:team_member, team: team, user: user)
    row = event_for('team_member', member.id)
    expect(row.attributes.slice('account_id', 'user_id')).to eq('account_id' => account.id, 'user_id' => user.id)
  end

  it 'logs retention sessions against their conversation' do
    session = RetentionSession.create!(account: account, conversation: conversation, started_by: user)
    row = event_for('retention_session', session.id)
    expect(row.attributes.slice('account_id', 'conversation_id', 'conversation_display_id', 'inbox_id'))
      .to eq('account_id' => account.id, 'conversation_id' => conversation.id, 'conversation_display_id' => conversation.display_id,
             'inbox_id' => inbox.id)
  end

  it 'emits agent_token_revoked for every account of the user when the access token is regenerated' do
    user = create(:user, account: account)
    create(:account_user, user: user, account: create(:account))
    expect { user.access_token.regenerate_token }
      .to change { CwEvent.where(kind: 'agent_token_revoked', user_id: user.id).count }.by(2)
  end

  it 'records the accounts and token row on agent_token_revoked without the token value' do
    other_account = create(:account)
    create(:account_user, user: user, account: other_account)
    user.access_token.regenerate_token
    rows = CwEvent.where(kind: 'agent_token_revoked', user_id: user.id)
    expect(rows.pluck(:account_id)).to contain_exactly(account.id, other_account.id)
    expect(rows.pluck(:op, :record_id, :changed_columns).uniq).to eq([['U', user.access_token.id, ['token']]])
  end

  it 'does not emit agent_token_revoked for a token of another owner type' do
    bot_token = create(:agent_bot).access_token
    expect { bot_token.regenerate_token }.not_to(change { CwEvent.where(kind: 'agent_token_revoked').count })
  end

  it 'does not emit agent_token_revoked when the access token row changes without a new token' do
    user
    expect { user.access_token.touch }.not_to(change { CwEvent.where(kind: 'agent_token_revoked').count }) # rubocop:disable Rails/SkipsModelValidations
  end

  it 'does not emit agent_token_revoked when a user signs in (devise tokens column)' do
    user = create(:user, account: account)
    expect { user.update!(tokens: { 'client' => { 'token' => 'y', 'expiry' => 2.weeks.from_now.to_i } }) }
      .not_to(change { CwEvent.where(kind: 'agent_token_revoked').count })
  end

  it 'writes no row for an inbox member whose inbox does not exist' do
    id = insert_returning_id('inbox_members', 'user_id, inbox_id, created_at, updated_at',
                             "#{user.id}, #{Inbox.maximum(:id).to_i + 1000}, now(), now()")
    expect(CwEvent.where(kind: 'inbox_member', record_id: id)).to be_empty
  end

  it 'writes no row for a team member whose team does not exist' do
    id = insert_returning_id('team_members', 'user_id, team_id, created_at, updated_at', "#{user.id}, #{Team.maximum(:id).to_i + 1000}, now(), now()")
    expect(CwEvent.where(kind: 'team_member', record_id: id)).to be_empty
  end

  it 'writes no row for an account user without an account' do
    id = insert_returning_id('account_users', 'user_id, created_at, updated_at', "#{user.id}, now(), now()")
    expect(CwEvent.where(kind: 'account_user', record_id: id)).to be_empty
  end

  it 'ignores label removal on contacts' do
    contact = create(:contact, account: account)
    contact.update!(label_list: ['vip'])
    expect { contact.update!(label_list: []) }.not_to(change { CwEvent.where(kind: 'label').count })
  end
end
