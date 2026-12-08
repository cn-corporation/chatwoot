require 'rails_helper'

RSpec.describe Featurable do
  it 'appends instant_switch after every existing feature' do
    expect(described_class::FEATURES.keys.last).to eq(59)
    expect(described_class::FEATURES[59]).to eq(:feature_instant_switch)
    expect(described_class::FEATURES[58]).to eq(:feature_companies)
  end

  it 'is off by default and can be enabled' do
    account = create(:account)
    expect(account.feature_enabled?('instant_switch')).to be(false)
    account.enable_features!(:instant_switch)
    expect(account.reload.enabled_features).to include('instant_switch' => true)
  end
end
