require 'rails_helper'

RSpec.describe MonoCms::BonusRequestsClient do
  let(:base_url) { 'https://cms.example.test' }
  let(:token) { 'cms-secret-token' }
  let(:endpoint) { "#{base_url}/api/v2/external/bonus-requests" }

  around do |example|
    with_modified_env(MONO_CMS_API_URL: "#{base_url}/", MONO_CMS_API_TOKEN: token) { example.run }
  end

  describe '.configured?' do
    it 'is true only when both the URL and the token are set' do
      expect(described_class.configured?).to be(true)

      with_modified_env(MONO_CMS_API_TOKEN: '') { expect(described_class.configured?).to be(false) }
      with_modified_env(MONO_CMS_API_URL: nil) { expect(described_class.configured?).to be(false) }
    end
  end

  describe '#initialize' do
    it 'refuses to build a client without configuration' do
      with_modified_env(MONO_CMS_API_TOKEN: nil) do
        expect { described_class.new }.to raise_error(described_class::NotConfigured)
      end
    end
  end

  describe '#create' do
    let(:item) { { 'id' => 42, 'player_id' => '8011-4264', 'status' => 'pending' } }

    it 'posts the request with the service token and returns the parsed body' do
      stub = stub_request(:post, endpoint)
             .with(
               headers: { 'X-API-Token' => token, 'Content-Type' => 'application/json' },
               body: {
                 player_id: '8011-4264', comment: 'weekend promo', sent_by: 'Anna (Chatwoot #7)',
                 idempotency_key: 'cw-1-2-7-key', telegram_id: 123_456_789
               }.to_json
             )
             .to_return(status: 200, body: { duplicate: false, item: item }.to_json, headers: { 'Content-Type' => 'application/json' })

      result = described_class.new.create(
        player_id: '8011-4264', telegram_id: 123_456_789, comment: 'weekend promo',
        sent_by: 'Anna (Chatwoot #7)', idempotency_key: 'cw-1-2-7-key'
      )

      expect(stub).to have_been_requested
      expect(result).to eq('duplicate' => false, 'item' => item)
    end

    it 'leaves telegram_id out when the conversation has none' do
      stub = stub_request(:post, endpoint)
             .with { |request| !JSON.parse(request.body).key?('telegram_id') }
             .to_return(status: 200, body: { duplicate: false, item: item }.to_json, headers: { 'Content-Type' => 'application/json' })

      described_class.new.create(player_id: '8011-4264', telegram_id: nil, comment: 'c', sent_by: 's', idempotency_key: 'k')

      expect(stub).to have_been_requested
    end

    it 'raises with the CMS detail on a validation error' do
      stub_request(:post, endpoint)
        .to_return(status: 422, body: { detail: 'player_id должен быть в формате xxxx-xxxx' }.to_json,
                   headers: { 'Content-Type' => 'application/json' })

      expect do
        described_class.new.create(player_id: '1', telegram_id: nil, comment: 'c', sent_by: 's', idempotency_key: 'k')
      end.to raise_error(described_class::Error) { |error|
        expect(error.status).to eq(422)
        expect(error.detail).to eq('player_id должен быть в формате xxxx-xxxx')
      }
    end

    it 'raises with status 0 when the CMS cannot be reached' do
      stub_request(:post, endpoint).to_timeout

      expect do
        described_class.new.create(player_id: '8011-4264', telegram_id: nil, comment: 'c', sent_by: 's', idempotency_key: 'k')
      end.to raise_error(described_class::Error) { |error| expect(error.status).to eq(0) }
    end

    it 'raises when a successful answer is not a JSON object' do
      stub_request(:post, endpoint).to_return(status: 200, body: '<html>proxy</html>', headers: { 'Content-Type' => 'text/html' })

      expect do
        described_class.new.create(player_id: '8011-4264', telegram_id: nil, comment: 'c', sent_by: 's', idempotency_key: 'k')
      end.to raise_error(described_class::Error) { |error| expect(error.status).to eq(200) }
    end
  end

  describe '#list' do
    it 'filters by telegram_id and limit' do
      stub = stub_request(:get, endpoint)
             .with(query: { telegram_id: '123', limit: '20' }, headers: { 'X-API-Token' => token })
             .to_return(status: 200, body: { items: [], total: 0 }.to_json, headers: { 'Content-Type' => 'application/json' })

      expect(described_class.new.list(telegram_id: 123, limit: 20)).to eq('items' => [], 'total' => 0)
      expect(stub).to have_been_requested
    end

    it 'filters by player_id when there is no telegram id' do
      stub = stub_request(:get, endpoint)
             .with(query: { player_id: '8011-4264', limit: '20' })
             .to_return(status: 200, body: { items: [], total: 0 }.to_json, headers: { 'Content-Type' => 'application/json' })

      described_class.new.list(player_id: '8011-4264', limit: 20)

      expect(stub).to have_been_requested
    end

    it 'raises on an authentication failure without echoing the token' do
      stub_request(:get, endpoint).with(query: hash_including({})).to_return(status: 401, body: { detail: 'invalid api token' }.to_json)

      expect { described_class.new.list(telegram_id: 1, limit: 20) }.to raise_error(described_class::Error) { |error|
        expect(error.status).to eq(401)
        expect(error.message).not_to include(token)
      }
    end
  end
end
