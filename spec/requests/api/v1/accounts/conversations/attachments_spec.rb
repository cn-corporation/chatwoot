require 'rails_helper'

RSpec.describe 'Conversation attachments', type: :request do
  let(:account) { create(:account) }
  let(:admin) { create(:user, :with_avatar, account: account, role: :administrator) }
  let(:agent) { create(:user, account: account, role: :agent) }
  let(:bot) { create(:agent_bot, :with_avatar, account: account) }
  let(:inbox) { create(:channel_api, account: account).inbox }
  let(:contact) { create(:contact, :with_avatar, account: account) }
  let(:conversation) { create(:conversation, account: account, inbox: inbox, contact: contact, assignee: admin) }
  let(:headers) { admin.create_new_auth_token }
  let(:started_at) { 2.days.ago.change(usec: 0) }
  let(:files) do
    {
      image: ['avatar.png', 'image/png'], file: ['sample.pdf', 'application/pdf'],
      audio: ['sample.mp3', 'audio/mpeg'], video: ['sample.mp4', 'video/mp4']
    }
  end
  let(:legacy_view) do
    <<~JBUILDER
      json.meta do
        json.total_count @attachments_count
      end

      json.payload @attachments do |attachment|
        json.message_id attachment.push_event_data[:message_id]
        json.thumb_url attachment.push_event_data[:thumb_url]
        json.data_url attachment.push_event_data[:data_url]
        json.file_size attachment.push_event_data[:file_size]
        json.file_type attachment.push_event_data[:file_type]
        json.extension attachment.push_event_data[:extension]
        json.width attachment.push_event_data[:width]
        json.height attachment.push_event_data[:height]
        json.created_at attachment.message.created_at.to_i
        json.sender attachment.message.sender.push_event_data if attachment.message.sender
      end
    JBUILDER
  end

  def get_attachments(target = conversation, params = {})
    get attachments_api_v1_account_conversation_url(account_id: account.id, id: target.display_id), params: params, headers: headers
  end

  # The response of the attachments action before it bounded the page by the workflow epoch and preloaded what the view reads.
  def legacy_body(target, page)
    Current.account = account
    attachments = target.attachments.includes(:message).order(created_at: :desc).page(page).per(AttachmentFinder::RESULTS_PER_PAGE)
    Api::V1::Accounts::ConversationsController.render(inline: legacy_view, type: :jbuilder,
                                                      assigns: { attachments_count: target.attachments.count, attachments: attachments })
  ensure
    Current.reset
  end

  def executed_statements(&)
    statements = []
    subscriber = lambda do |*, payload|
      statements << payload[:sql] unless payload[:cached] || %w[SCHEMA TRANSACTION].include?(payload[:name])
    end
    ActiveSupport::Notifications.subscribed(subscriber, 'sql.active_record', &)
    statements
  end

  def add_attachment(message, file_type, created_at, **attributes)
    attachment = message.attachments.new(account_id: account.id, file_type: file_type, created_at: created_at, **attributes)
    return attachment unless files.key?(file_type)

    filename, content_type = files.fetch(file_type)
    metadata = { identified: true, analyzed: true }
    metadata.update(width: 320 + message.attachments.size, height: 180) if %i[image video].include?(file_type)
    attachment.file.attach(io: Rails.root.join('spec/assets', filename).open, filename: filename, content_type: content_type, metadata: metadata)
    attachment
  end

  # Saves a message of +target+ sent at +minutes+ after started_at carrying one attachment per entry of +kinds+.
  def message_with(target, minutes, sender, kinds, message_type: :outgoing)
    created_at = started_at + minutes.minutes
    message = Message.new(account: account, inbox: target.inbox, conversation: Conversation.find(target.id), sender: sender,
                          message_type: message_type, content: "message #{minutes}", created_at: created_at)
    kinds.each_with_index do |(file_type, attributes), index|
      add_attachment(message, file_type, created_at + index.seconds, **attributes.to_h)
    end
    message.save!
    message
  end

  # Gives +target+ attachments of every rendered type from a contact, two agents, an agent bot and a message without a sender.
  def mixed_attachments(target)
    message_with(target, 1, target.contact, [[:image], [:audio]], message_type: :incoming)
    message_with(target, 2, admin, [[:file], [:video], [:image]])
    location = { coordinates_lat: 12.5, coordinates_long: -3.25, fallback_title: 'Office', external_url: 'https://maps.example.com/office' }
    message_with(target, 3, agent, [[:location, location]])
    message_with(target, 4, bot, [[:contact, { fallback_title: '+15550001', meta: { 'firstName' => 'Ann', 'lastName' => 'Lee' } }]])
    message_with(target, 5, nil, [[:fallback, { fallback_title: 'Shared post', external_url: 'https://example.com/post' }]])
    message_with(target, 6, target.contact, [[:image], [:file]], message_type: :incoming)
  end

  def start_retention(target = conversation)
    Retention::EntryService.new(Conversation.find(target.id)).perform(started_by: admin)
  end

  # Closes the active retention session with the columns Retention::Workflow#complete writes, without the snapshot upload.
  def complete_retention(target, session)
    session.update_columns(completed_at: Time.current, completed_by_id: admin.id, snapshot_id: SecureRandom.uuid, snapshot_digest: 'digest') # rubocop:disable Rails/SkipsModelValidations
    archived = Conversation.find(target.id)
    archived.update_columns(active_retention_session_id: nil, workflow_epoch: archived.workflow_epoch + 1, # rubocop:disable Rails/SkipsModelValidations
                            retention_archived_at: session.completed_at)
  end

  describe 'the JSON of a conversation with mixed attachment types from several senders' do
    before { mixed_attachments(conversation) }

    it 'is byte-identical to the previous response on every page, past the last one and for unusable page params' do
      stub_const('AttachmentFinder::RESULTS_PER_PAGE', 4)

      [nil, '1', '2', '3', '4', '0', 'x'].each do |page|
        get_attachments(conversation, page.nil? ? {} : { page: page })

        expect(response).to have_http_status(:success)
        expect(response.body).to eq(legacy_body(Conversation.find(conversation.id), page))
      end
    end

    it 'is byte-identical to the previous response when every attachment fits on one page' do
      get_attachments

      body = response.parsed_body
      expect(body['meta']['total_count']).to eq(10)
      expected_types = { 'image' => 3, 'file' => 2, 'audio' => 1, 'video' => 1, 'location' => 1, 'contact' => 1, 'fallback' => 1 }
      expect(body['payload'].pluck('file_type').tally).to eq(expected_types)
      expect(body['payload'].map { |item| item.dig('sender', 'type') }.uniq).to contain_exactly('contact', 'user', 'agent_bot', nil)
      expect(response.body).to eq(legacy_body(Conversation.find(conversation.id), nil))
    end
  end

  it 'issues the same statements whatever the number of attachments, file types and senders' do
    light = create(:conversation, account: account, inbox: inbox, contact: contact, assignee: admin)
    message_with(light, 1, contact, [[:image]], message_type: :incoming)
    message_with(light, 2, admin, [[:file]])
    message_with(light, 3, bot, [[:image]])
    heavy = create(:conversation, account: account, inbox: inbox, contact: contact, assignee: admin)
    mixed_attachments(heavy)
    message_with(heavy, 7, agent, [[:image], [:image], [:file]])
    get_attachments(light)

    light_statements = executed_statements { get_attachments(light) }
    heavy_statements = executed_statements { get_attachments(heavy) }

    expect(response.parsed_body['payload'].size).to eq(13)
    expect(heavy_statements.size).to eq(light_statements.size)
  end

  it 'reads the attachments without locking the conversation row' do
    message_with(conversation, 1, contact, [[:image]], message_type: :incoming)
    headers

    statements = executed_statements { get_attachments }

    expect(response).to have_http_status(:success)
    expect(statements.grep(/FOR UPDATE/)).to be_empty
  end

  it 'leaves out attachments of a retention session started after the conversation was loaded' do
    earlier = message_with(conversation, 1, contact, [[:image]], message_type: :incoming)
    newer = nil
    allow(AttachmentFinder).to receive(:new).and_wrap_original do |original, *args|
      start_retention
      newer = message_with(conversation, 2, contact, [[:image], [:file]], message_type: :incoming)
      original.call(*args)
    end

    get_attachments

    expect(response).to have_http_status(:success)
    expect(newer.retention_session_id).to be_present
    expect(newer.workflow_epoch).to be > conversation.workflow_epoch
    expect(response.parsed_body['meta']['total_count']).to eq(1)
    expect(response.parsed_body['payload'].pluck('message_id')).to eq([earlier.id])
  end

  it 'returns the same attachments as without the epoch bound for a conversation that went through a retention session' do
    message_with(conversation, 1, contact, [[:image]], message_type: :incoming)
    session = start_retention
    message_with(conversation, 2, contact, [[:file], [:audio]], message_type: :incoming)
    complete_retention(conversation, session)
    message_with(conversation, 3, admin, [[:image]])
    epochs = Message.where(conversation_id: conversation.id).pluck(:workflow_epoch)

    get_attachments

    expect(epochs).to contain_exactly(0, 1, 2)
    expect(response.parsed_body['payload'].size).to eq(4)
    expect(response.body).to eq(legacy_body(Conversation.find(conversation.id), nil))
  end
end
