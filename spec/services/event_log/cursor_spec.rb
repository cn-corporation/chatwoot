require 'rails_helper'

RSpec.describe EventLog::Cursor do
  it 'round-trips txid and id' do
    token = described_class.encode(txid: 123_456_789_012, id: 42)
    expect(described_class.decode(token)).to eq([123_456_789_012, 42])
  end

  it 'encodes URL-safe base64 of the versioned position' do
    token = described_class.encode(txid: 7, id: 9)
    expect(token).to match(/\A[A-Za-z0-9_-]+\z/)
    expect(Base64.urlsafe_decode64(token)).to eq('v1:7:9')
  end

  it 'rejects garbage' do
    expect { described_class.decode('garbage') }.to raise_error(described_class::Invalid)
    expect { described_class.decode('%%%') }.to raise_error(described_class::Invalid)
    expect { described_class.decode('') }.to raise_error(described_class::Invalid)
    expect { described_class.decode(nil) }.to raise_error(described_class::Invalid)
  end

  it 'rejects an unknown version' do
    expect { described_class.decode(Base64.urlsafe_encode64('v2:1:2')) }.to raise_error(described_class::Invalid)
  end

  it 'rejects negative numbers' do
    expect { described_class.decode(Base64.urlsafe_encode64('v1:-1:2')) }.to raise_error(described_class::Invalid)
    expect { described_class.decode(Base64.urlsafe_encode64('v1:1:-2')) }.to raise_error(described_class::Invalid)
  end

  it 'rejects numbers that do not fit a bigint' do
    expect { described_class.decode(Base64.urlsafe_encode64("v1:#{2**63}:1")) }.to raise_error(described_class::Invalid)
    expect { described_class.decode(Base64.urlsafe_encode64("v1:1:#{2**63}")) }.to raise_error(described_class::Invalid)
  end
end
