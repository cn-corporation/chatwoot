require 'rails_helper'

RSpec.describe MonoCrm::ClientSummaryClient do
  let(:base_url) { 'https://crm.example.test' }
  let(:secret) { 'crm-lookup-secret' }
  let(:endpoint) { "#{base_url}/api/v2/crm/support/client-summary/123456789" }
  let(:first_deposit) { { 'at' => '2025-02-25T12:00:00+02:00', 'amount' => 1000, 'currency' => 'UAH', 'usd' => 24.12 } }
  let(:lookup) { { telegram_id: 123_456_789, account_id: 1, inbox_id: 2 } }

  around do |example|
    with_modified_env(MONO_CRM_API_URL: "#{base_url}/", MONO_CRM_LOOKUP_SECRET: secret) { example.run }
  end

  def json_response(body, status: 200)
    { status: status, body: body.to_json, headers: { 'Content-Type' => 'application/json' } }
  end

  it 'is configured only when both the URL and the secret are set' do
    expect(described_class.configured?).to be(true)

    with_modified_env(MONO_CRM_LOOKUP_SECRET: '') { expect(described_class.configured?).to be(false) }
    with_modified_env(MONO_CRM_API_URL: nil) do
      expect(described_class.configured?).to be(false)
      expect { described_class.new }.to raise_error(described_class::NotConfigured)
    end
  end

  it 'asks with the secret, the account and the inbox and returns the inviter and the first deposit' do
    stub = stub_request(:get, endpoint)
           .with(query: { account_id: '1', inbox_id: '2' }, headers: { 'x-mono-crm-secret' => secret })
           .to_return(json_response({ club_id: '100001', inviter_id: '1111-2222', first_deposit: first_deposit }))

    expect(described_class.new.find(**lookup)).to eq('inviter_id' => '1111-2222', 'first_deposit' => first_deposit)
    expect(stub).to have_been_requested
  end

  it 'returns nils for a player with neither' do
    stub_request(:get, endpoint).with(query: hash_including({}))
                                .to_return(json_response({ club_id: '100001', inviter_id: nil, first_deposit: nil }))

    expect(described_class.new.find(**lookup)).to eq('inviter_id' => nil, 'first_deposit' => nil)
  end

  it 'raises without echoing the secret when mono-crm refuses' do
    stub_request(:get, endpoint).with(query: hash_including({})).to_return(json_response({ detail: 'wrong' }, status: 401))

    expect { described_class.new.find(**lookup) }.to raise_error(described_class::Error) { |error|
      expect(error.message).to include('401')
      expect(error.message).not_to include(secret)
    }
  end

  it 'raises when mono-crm cannot be reached or does not answer with an object' do
    stub_request(:get, endpoint).with(query: hash_including({})).to_timeout
    expect { described_class.new.find(**lookup) }.to raise_error(described_class::Error)

    stub_request(:get, endpoint).with(query: hash_including({}))
                                .to_return(status: 200, body: '<html>proxy</html>', headers: { 'Content-Type' => 'text/html' })
    expect { described_class.new.find(**lookup) }.to raise_error(described_class::Error)
  end
end
