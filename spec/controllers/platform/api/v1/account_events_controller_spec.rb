require 'rails_helper'

RSpec.describe 'Platform Account Events API', type: :request do
  self.use_transactional_tests = false

  let!(:account) { create(:account) }
  let(:platform_app) { create(:platform_app) }
  let(:headers) { { api_access_token: platform_app.access_token.token } }
  let(:path) { "/platform/api/v1/accounts/#{account.id}/events" }

  before do
    EventLog::Pruner.reset!
    EventLog::Installation.reset!
  end

  after do
    EventLog::Pruner.reset!
    EventLog::Installation.reset!
    ActiveRecord::Base.connection.execute(<<~SQL.squish)
      TRUNCATE access_tokens, accounts, audits, channel_web_widgets, companies, contact_inboxes, contacts, conversations,
               cw_events, cw_event_prune_marks, inboxes, messages, platform_apps, platform_app_permissibles,
               users, working_hours RESTART IDENTITY CASCADE
    SQL
  end

  def json
    response.parsed_body
  end

  context 'when the request is not authenticated' do
    it 'returns unauthorized without a token' do
      get path

      expect(response).to have_http_status(:unauthorized)
      expect(json).to eq('error' => 'Invalid access_token')
    end

    it 'returns unauthorized for an invalid token' do
      get path, headers: { api_access_token: 'invalid' }

      expect(response).to have_http_status(:unauthorized)
    end

    it 'returns unauthorized when the token does not belong to a platform app' do
      user = create(:user)

      get path, headers: { api_access_token: user.access_token.token }

      expect(response).to have_http_status(:unauthorized)
    end
  end

  context 'when the platform app has no permission on the account' do
    it 'returns unauthorized' do
      get path, headers: headers

      expect(response).to have_http_status(:unauthorized)
      expect(json).to eq('error' => 'Non permissible resource')
    end
  end

  context 'when the platform app is permissible on the account' do
    before { create(:platform_app_permissible, platform_app: platform_app, permissible: account) }

    it 'returns the head cursor and no events without a cursor' do
      get path, headers: headers

      expect(response).to have_http_status(:ok)
      expect(response.headers['Cache-Control']).to include('no-store')
      expect(json.keys).to contain_exactly('events', 'cursor', 'has_more', 'oldest_open_tx_age_ms')
      expect(json['events']).to eq([])
      expect(json['cursor']).to be_present
      expect(json['has_more']).to be(false)
    end

    it 'returns the events written after the cursor of a previous call' do
      conversation = create(:conversation, account: account)
      get path, headers: headers
      cursor = json['cursor']
      message = create(:message, conversation: conversation, account: account)

      get path, params: { cursor: cursor }, headers: headers

      expect(response).to have_http_status(:ok)
      event = json['events'].find { |item| item['kind'] == 'message' }
      expect(event).to include('record_id' => message.id, 'op' => 'I', 'conversation_id' => conversation.display_id)
      expect(json['has_more']).to be(false)
      expect(json['oldest_open_tx_age_ms']).to be_a(Integer)
    end

    it 'does not return events of another account' do
      other_conversation = create(:conversation)
      get path, headers: headers
      cursor = json['cursor']
      create(:message, conversation: other_conversation, account: other_conversation.account)

      get path, params: { cursor: cursor }, headers: headers

      expect(json['events']).to eq([])
    end

    it 'returns not found for an unknown account' do
      get '/platform/api/v1/accounts/0/events', headers: headers

      expect(response).to have_http_status(:not_found)
    end

    it 'returns invalid_cursor for a cursor that cannot be decoded' do
      get path, params: { cursor: '%%%' }, headers: headers

      expect(response).to have_http_status(:bad_request)
      expect(json).to eq('error' => 'invalid_cursor')
    end

    it 'returns invalid_cursor for a present but empty cursor' do
      get "#{path}?cursor=", headers: headers

      expect(response).to have_http_status(:bad_request)
      expect(json).to eq('error' => 'invalid_cursor')
    end

    it 'returns invalid_cursor for a cursor parameter without a value' do
      get "#{path}?cursor", headers: headers

      expect(response).to have_http_status(:bad_request)
      expect(json).to eq('error' => 'invalid_cursor')
    end

    it 'returns cursor_expired for a cursor from the future' do
      get path, headers: headers
      txid, id = EventLog::Cursor.decode(json['cursor'])

      get path, params: { cursor: EventLog::Cursor.encode(txid: txid + 1_000_000, id: id) }, headers: headers

      expect(response).to have_http_status(:gone)
      expect(json).to eq('error' => 'cursor_expired')
    end

    it 'returns cursor_expired when rows after the cursor have been pruned' do
      get path, headers: headers
      txid, id = EventLog::Cursor.decode(json['cursor'])
      ActiveRecord::Base.connection.execute(
        "INSERT INTO cw_event_prune_marks (account_id, txid, event_id, updated_at) VALUES (#{account.id}, #{txid}, #{id + 5}, now())"
      )

      get path, params: { cursor: EventLog::Cursor.encode(txid: txid, id: id) }, headers: headers

      expect(response).to have_http_status(:gone)
      expect(json).to eq('error' => 'cursor_expired')
    end

    context 'with the limit parameter' do
      def seed_events(count)
        ActiveRecord::Base.connection.execute(<<~SQL.squish)
          INSERT INTO cw_events (account_id, txid, kind, op, record_id, created_at)
          SELECT #{account.id}, pg_current_xact_id()::text::bigint, 'message', 'I', n, now() FROM generate_series(1, #{count}) n
        SQL
      end

      let(:start_cursor) do
        get path, headers: headers
        json['cursor']
      end

      it 'caps the limit at 1000' do
        cursor = start_cursor
        seed_events(1_001)

        get path, params: { cursor: cursor, limit: 5000 }, headers: headers

        expect(response).to have_http_status(:ok)
        expect(json['events'].size).to eq(1_000)
        expect(json['has_more']).to be(true)
      end

      it 'defaults the limit to 500' do
        cursor = start_cursor
        seed_events(501)

        get path, params: { cursor: cursor }, headers: headers

        expect(json['events'].size).to eq(500)
        expect(json['has_more']).to be(true)
      end

      it 'honours a smaller limit' do
        cursor = start_cursor
        seed_events(3)

        get path, params: { cursor: cursor, limit: 2 }, headers: headers

        expect(json['events'].size).to eq(2)
        expect(json['has_more']).to be(true)
      end

      ['0', '-1', 'abc', '1.5', '', '10x'].each do |value|
        it "returns invalid_limit for limit=#{value.inspect}" do
          get path, params: { limit: value }, headers: headers

          expect(response).to have_http_status(:bad_request)
          expect(json).to eq('error' => 'invalid_limit')
        end
      end
    end

    context 'when the event log is only partially installed' do
      def get_inside_rolled_back_ddl(ddl)
        ActiveRecord::Base.transaction do
          ActiveRecord::Base.connection.execute(ddl)
          get path, headers: headers
          raise ActiveRecord::Rollback
        end
      end

      it 'returns service unavailable while a cw_events trigger is disabled' do
        get_inside_rolled_back_ddl('ALTER TABLE conversations DISABLE TRIGGER cw_events_conversations_tr')

        expect(response).to have_http_status(:service_unavailable)
        expect(response.headers['Cache-Control']).to include('no-store')
        expect(json).to eq('error' => 'event_log_incomplete')
      end

      it 'returns service unavailable while a cw_events trigger is missing' do
        get_inside_rolled_back_ddl('DROP TRIGGER cw_events_team_members_tr ON team_members')

        expect(response).to have_http_status(:service_unavailable)
        expect(json).to eq('error' => 'event_log_incomplete')
      end

      it 'returns service unavailable without the prune marks table' do
        get_inside_rolled_back_ddl('DROP TABLE cw_event_prune_marks')

        expect(response).to have_http_status(:service_unavailable)
        expect(json).to eq('error' => 'event_log_incomplete')
      end

      it 'does not prune or read while incomplete' do
        allow(EventLog::Pruner).to receive(:call)
        allow(EventLog::Reader).to receive(:new)

        get_inside_rolled_back_ddl('ALTER TABLE messages DISABLE TRIGGER cw_events_messages_tr')

        expect(EventLog::Pruner).not_to have_received(:call)
        expect(EventLog::Reader).not_to have_received(:new)
      end
    end

    context 'with the pruner' do
      it 'invokes the pruner once per request' do
        allow(EventLog::Pruner).to receive(:call).and_call_original

        get path, headers: headers

        expect(EventLog::Pruner).to have_received(:call).once
      end

      it 'still returns 200 and logs a warning when the pruner raises' do
        allow(EventLog::Pruner).to receive(:call).and_raise(ActiveRecord::StatementInvalid, 'boom')
        allow(Rails.logger).to receive(:warn)

        get path, headers: headers

        expect(response).to have_http_status(:ok)
        expect(Rails.logger).to have_received(:warn).with(/ActiveRecord::StatementInvalid/)
      end
    end
  end
end
