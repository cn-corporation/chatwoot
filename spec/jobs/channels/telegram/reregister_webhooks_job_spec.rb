require 'rails_helper'

RSpec.describe Channels::Telegram::ReregisterWebhooksJob do
  let!(:first_channel) { create(:channel_telegram, bot_token: '111:first') }
  let!(:second_channel) { create(:channel_telegram, bot_token: '222:second') }
  let(:set_webhook) { %r{\Ahttps://api\.telegram\.org/bot\d+:\w+/setWebhook\z} }

  before do
    Redis::Alfred.delete(described_class::LOCK_KEY)
    stub_request(:post, set_webhook).to_return(status: 200, body: { ok: true, result: true }.to_json,
                                               headers: { 'Content-Type' => 'application/json' })
    stub_request(:post, /deleteWebhook/)
  end

  after { Redis::Alfred.delete(described_class::LOCK_KEY) }

  it 'sets the webhook of every bot without deleting it first' do
    described_class.perform_now

    expect(a_request(:post, "https://api.telegram.org/bot#{first_channel.bot_token}/setWebhook")).to have_been_made.once
    expect(a_request(:post, "https://api.telegram.org/bot#{second_channel.bot_token}/setWebhook")).to have_been_made.once
    expect(a_request(:post, /deleteWebhook/)).not_to have_been_made
  end

  it 'does the work only once when several Sidekiq processes enqueue it on startup' do
    3.times { described_class.perform_now }

    expect(a_request(:post, set_webhook)).to have_been_made.twice
  end

  it 'runs again once the lock has expired' do
    described_class.perform_now
    Redis::Alfred.delete(described_class::LOCK_KEY)
    described_class.perform_now

    expect(a_request(:post, set_webhook)).to have_been_made.times(4)
  end

  it 'keeps going and logs when Telegram refuses one bot' do
    stub_request(:post, "https://api.telegram.org/bot#{first_channel.bot_token}/setWebhook")
      .to_return(status: 429, body: { ok: false, error_code: 429, description: 'Too Many Requests: retry after 1' }.to_json,
                 headers: { 'Content-Type' => 'application/json' })
    allow(Rails.logger).to receive(:error)

    described_class.perform_now

    expect(Rails.logger).to have_received(:error).with(/setWebhook failed for channel##{first_channel.id}/)
    expect(a_request(:post, "https://api.telegram.org/bot#{second_channel.bot_token}/setWebhook")).to have_been_made.once
    expect(a_request(:post, /deleteWebhook/)).not_to have_been_made
  end
end
