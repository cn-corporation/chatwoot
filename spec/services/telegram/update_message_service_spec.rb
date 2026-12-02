require 'rails_helper'

describe Telegram::UpdateMessageService do
  let!(:telegram_channel) { create(:channel_telegram) }
  let(:common_message_params) do
    {
      'from': {
        'id': 123,
        'username': 'sojan'
      },
      'chat': {
        'id': 789,
        'type': 'private'
      },
      'date': Time.now.to_i,
      'edit_date': Time.now.to_i
    }
  end

  let(:text_update_params) do
    {
      'update_id': 1,
      'edited_message': common_message_params.merge(
        'message_id': 48,
        'text': 'updated message'
      )
    }
  end

  let(:caption_update_params) do
    {
      'update_id': 2,
      'edited_message': common_message_params.merge(
        'message_id': 49,
        'caption': 'updated caption'
      )
    }
  end

  describe '#perform' do
    context 'when valid update message params' do
      let(:contact_inbox) { create(:contact_inbox, inbox: telegram_channel.inbox, source_id: common_message_params[:chat][:id]) }
      let(:conversation) { create(:conversation, contact_inbox: contact_inbox) }

      it 'updates the message text when text is present' do
        message = create(:message, conversation: conversation, source_id: text_update_params[:edited_message][:message_id])
        described_class.new(inbox: telegram_channel.inbox, params: text_update_params.with_indifferent_access).perform
        expect(message.reload.content).to eq('updated message')
      end

      it 'updates the message caption when caption is present' do
        message = create(:message, conversation: conversation, source_id: caption_update_params[:edited_message][:message_id])
        described_class.new(inbox: telegram_channel.inbox, params: caption_update_params.with_indifferent_access).perform
        expect(message.reload.content).to eq('updated caption')
      end

      context 'when business message' do
        let(:text_update_params) do
          {
            'update_id': 1,
            'edited_business_message': common_message_params.merge(
              'message_id': 48,
              'text': 'updated message'
            )
          }
        end

        it 'updates the message text when text is present' do
          message = create(:message, conversation: conversation, source_id: text_update_params[:edited_business_message][:message_id])
          described_class.new(inbox: telegram_channel.inbox, params: text_update_params.with_indifferent_access).perform
          expect(message.reload.content).to eq('updated message')
        end
      end
    end

    context 'when the edited message carries media' do
      let(:contact_inbox) { create(:contact_inbox, inbox: telegram_channel.inbox, source_id: common_message_params[:chat][:id]) }
      let(:conversation) { create(:conversation, contact_inbox: contact_inbox) }
      let(:bot_token) { telegram_channel.bot_token }
      let(:message) do
        create(:message, conversation: conversation, source_id: 77, content: 'old caption',
                         content_attributes: { 'telegram_file_unique_id' => 'old-unique-id' })
      end
      let(:service) { described_class.new(inbox: telegram_channel.inbox, params: params.with_indifferent_access) }

      def stub_telegram_file(file_id, file_path, fixture)
        get_file_body = { ok: true, result: { file_path: file_path } }.to_json
        stub_request(:get, "https://api.telegram.org/bot#{bot_token}/getFile").with(query: { file_id: file_id })
                                                                              .to_return(status: 200, body: get_file_body,
                                                                                         headers: { 'Content-Type' => 'application/json' })
        stub_request(:get, "https://api.telegram.org/file/bot#{bot_token}/#{file_path}")
          .to_return(status: 200, body: File.binread("spec/assets/#{fixture}"))
      end

      def attach_old_image(msg)
        msg.attachments.create!(account_id: msg.account_id, file_type: :image,
                                file: { io: File.open('spec/assets/avatar.png'), filename: 'old.png', content_type: 'image/png' })
      end

      def file_checksum(fixture)
        Digest::MD5.file("spec/assets/#{fixture}").base64digest
      end

      def edited(extra)
        { 'update_id': 5, 'edited_message': common_message_params.merge('message_id': 77).merge(extra) }
      end

      before do
        stub_request(:any, /api.telegram.org/).to_return(status: 200, body: {}.to_json, headers: { 'Content-Type' => 'application/json' })
        attach_old_image(message)
      end

      context 'when a photo is replaced with a new file' do
        let(:params) do
          edited('photo': [{ 'file_id': 'small', 'file_unique_id': 'new-small' }, { 'file_id': 'big', 'file_unique_id': 'new-unique-id' }],
                 'caption': 'new caption')
        end

        before { stub_telegram_file('big', 'photos/file_1.jpg', 'sample.png') }

        it 'replaces the attachment with the new file' do
          service.perform
          message.reload
          expect(message.attachments.count).to eq(1)
          attachment = message.attachments.first
          expect(attachment.file_type).to eq('image')
          expect(attachment.file.blob.filename.to_s).to eq('file_1.jpg')
          expect(attachment.file.blob.checksum).to eq(file_checksum('sample.png'))
          expect(attachment.file.blob.checksum).not_to eq(file_checksum('avatar.png'))
        end

        it 'keeps the message identity, updates the content and stores the new file_unique_id' do
          original = message.reload.slice(:id, :source_id, :created_at)
          service.perform
          message.reload
          expect(message.content).to eq('new caption')
          expect(message.content_attributes['telegram_file_unique_id']).to eq('new-unique-id')
          expect(message.slice(:id, :source_id, :created_at)).to eq(original)
        end

        it 'leaves location and contact attachments untouched' do
          message.attachments.create!(account_id: message.account_id, file_type: :location, coordinates_lat: 1, coordinates_long: 2)
          message.attachments.create!(account_id: message.account_id, file_type: :contact, fallback_title: '123')
          service.perform
          expect(message.reload.attachments.pluck(:file_type)).to contain_exactly('image', 'location', 'contact')
        end
      end

      context 'when the replacement is announced to listeners' do
        let(:params) { edited('photo': [{ 'file_id': 'big', 'file_unique_id': 'new-unique-id' }], 'caption': 'new caption') }
        let(:dispatched) { [] }

        before do
          stub_telegram_file('big', 'photos/file_5.jpg', 'sample.png')
          allow(Rails.configuration.dispatcher).to receive(:dispatch) do |event, _time, data|
            dispatched << data[:message] if event == Events::Types::MESSAGE_UPDATED
          end
        end

        it 'exposes only the new file on the dispatched message' do
          service.perform
          expect(dispatched.size).to eq(1)
          payload = dispatched.first.push_event_data[:attachments]
          expect(payload.size).to eq(1)
          expect(payload.first[:id]).to eq(message.reload.attachments.first.id)
          expect(dispatched.first.attachments.map(&:id)).to eq(message.attachments.map(&:id))
        end
      end

      context 'when the new file is rejected by attachment validation' do
        let(:params) do
          edited('document': { 'file_id': 'doc', 'file_unique_id': 'doc-unique', 'mime_type': 'application/x-msdownload' },
                 'caption': 'still updated')
        end

        before do
          bad_file_body = { ok: true, result: { file_path: 'documents/bad.exe' } }.to_json
          stub_request(:get, "https://api.telegram.org/bot#{bot_token}/getFile").with(query: { file_id: 'doc' })
                                                                                .to_return(status: 200, body: bad_file_body,
                                                                                           headers: { 'Content-Type' => 'application/json' })
          stub_request(:get, "https://api.telegram.org/file/bot#{bot_token}/documents/bad.exe")
            .to_return(status: 200, body: 'MZ', headers: { 'Content-Type' => 'application/x-msdownload' })
          # rubocop:disable RSpec/AnyInstance
          allow_any_instance_of(Attachment).to receive(:should_validate_file?).and_return(true)
          # rubocop:enable RSpec/AnyInstance
          allow(Rails.logger).to receive(:warn)
        end

        it 'keeps the old attachment and id, still updates the content and logs a warning' do
          attachment_id = message.attachments.first.id
          expect { service.perform }.not_to raise_error
          message.reload
          expect(message.attachments.pluck(:id)).to eq([attachment_id])
          expect(message.content_attributes['telegram_file_unique_id']).to eq('old-unique-id')
          expect(message.content).to eq('still updated')
          expect(Rails.logger).to have_received(:warn).with(/rejected by validation/)
        end
      end

      context 'when it is a business message edit' do
        let(:params) do
          { 'update_id': 6,
            'edited_business_message': common_message_params.merge('message_id': 77, 'caption': 'biz caption',
                                                                   'photo': [{ 'file_id': 'big', 'file_unique_id': 'biz-unique' }]) }
        end

        before { stub_telegram_file('big', 'photos/file_6.jpg', 'sample.png') }

        it 'replaces the attachment' do
          service.perform
          message.reload
          expect(message.attachments.count).to eq(1)
          expect(message.attachments.first.file.blob.filename.to_s).to eq('file_6.jpg')
          expect(message.content).to eq('biz caption')
          expect(message.content_attributes['telegram_file_unique_id']).to eq('biz-unique')
        end
      end

      context 'when only the caption of a media message is edited' do
        let(:params) { edited('photo': [{ 'file_id': 'big', 'file_unique_id': 'old-unique-id' }], 'caption': 'new caption') }

        it 'does not download anything and keeps the attachment' do
          attachment_id = message.attachments.first.id
          service.perform
          expect(a_request(:get, /getFile/)).not_to have_been_made
          expect(message.reload.attachments.pluck(:id)).to eq([attachment_id])
          expect(message.content).to eq('new caption')
        end
      end

      context 'when the message has no stored file_unique_id' do
        let(:params) { edited('photo': [{ 'file_id': 'big', 'file_unique_id': 'any-id' }], 'caption': 'cap') }

        before do
          message.update!(content_attributes: {})
          stub_telegram_file('big', 'photos/file_2.jpg', 'sample.png')
        end

        it 'replaces the attachment' do
          service.perform
          expect(message.reload.attachments.count).to eq(1)
          expect(message.attachments.first.file.blob.filename.to_s).to eq('file_2.jpg')
          expect(message.content_attributes['telegram_file_unique_id']).to eq('any-id')
        end
      end

      context 'when a document is replaced' do
        let(:params) do
          edited('document': { 'file_id': 'doc', 'file_unique_id': 'doc-unique', 'mime_type': 'application/pdf', 'file_name': 'sample.pdf' },
                 'caption': 'doc caption')
        end

        before { stub_telegram_file('doc', 'documents/file_3.pdf', 'sample.pdf') }

        it 'replaces the file attachment' do
          service.perform
          message.reload
          expect(message.attachments.count).to eq(1)
          attachment = message.attachments.first
          expect(attachment.file_type).to eq('file')
          expect(attachment.file.blob.filename.to_s).to eq('file_3.pdf')
          expect(attachment.file.blob.checksum).to eq(file_checksum('sample.pdf'))
          expect(message.content).to eq('doc caption')
        end
      end

      context 'when getFile fails' do
        let(:params) { edited('photo': [{ 'file_id': 'big', 'file_unique_id': 'new-unique-id' }], 'caption': 'new caption') }

        before do
          stub_request(:get, "https://api.telegram.org/bot#{bot_token}/getFile").with(query: { file_id: 'big' })
                                                                                .to_return(status: 400, body: { ok: false }.to_json,
                                                                                           headers: { 'Content-Type' => 'application/json' })
          allow(Rails.logger).to receive(:warn)
        end

        it 'keeps the old attachment, logs a warning and does not raise' do
          attachment_id = message.attachments.first.id
          expect { service.perform }.not_to raise_error
          message.reload
          expect(message.attachments.pluck(:id)).to eq([attachment_id])
          expect(message.content_attributes['telegram_file_unique_id']).to eq('old-unique-id')
          expect(message.content).to eq('new caption')
          expect(Rails.logger).to have_received(:warn).with(/Telegram edited media/)
        end
      end

      context 'when the download raises' do
        let(:params) { edited('photo': [{ 'file_id': 'big', 'file_unique_id': 'new-unique-id' }]) }

        before do
          stub_telegram_file('big', 'photos/file_4.jpg', 'sample.png')
          allow(Down).to receive(:download).and_raise(Down::ConnectionError, 'boom')
          allow(Rails.logger).to receive(:warn)
        end

        it 'keeps the old attachment and does not raise' do
          attachment_id = message.attachments.first.id
          expect { service.perform }.not_to raise_error
          expect(message.reload.attachments.pluck(:id)).to eq([attachment_id])
          expect(Rails.logger).to have_received(:warn).with(/Telegram edited media/)
        end
      end

      context 'when a voice note is part of the edit' do
        let(:params) { edited('voice': { 'file_id': 'v', 'file_unique_id': 'voice-unique', 'duration': 3 }, 'caption': 'voice caption') }

        it 'ignores the voice and only updates the content' do
          attachment_id = message.attachments.first.id
          service.perform
          expect(a_request(:get, /getFile/)).not_to have_been_made
          expect(message.reload.attachments.pluck(:id)).to eq([attachment_id])
          expect(message.content).to eq('voice caption')
        end
      end

      context 'when a text-only edit arrives' do
        let(:params) { edited('text': 'only text') }

        it 'updates the content and keeps the attachment' do
          attachment_id = message.attachments.first.id
          service.perform
          expect(message.reload.content).to eq('only text')
          expect(message.attachments.pluck(:id)).to eq([attachment_id])
          expect(message.content_attributes['telegram_file_unique_id']).to eq('old-unique-id')
        end
      end
    end

    context 'when invalid update message params' do
      it 'will not raise errors' do
        expect do
          described_class.new(inbox: telegram_channel.inbox, params: {}).perform
        end.not_to raise_error
      end
    end
  end
end
