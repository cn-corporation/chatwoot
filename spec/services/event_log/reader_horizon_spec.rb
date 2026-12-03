require 'rails_helper'

RSpec.describe EventLog::Reader, '.horizon' do
  def horizon(xip: [], activity: [])
    described_class.horizon(xmax: 1_000, xip: xip, activity: activity)
  end

  it 'is bounded by xmax when nothing is in progress' do
    expect(horizon).to eq([1_000, 0])
  end

  it 'is bounded by an in-progress transaction of this database and reports its age' do
    expect(horizon(xip: [700, 900], activity: [[700, true, 1_500], [900, true, 20]])).to eq([700, 1_500])
  end

  it 'ignores in-progress transactions of other databases' do
    expect(horizon(xip: [700], activity: [[700, false, 60_000]])).to eq([1_000, 0])
  end

  it 'treats an in-progress transaction missing from pg_stat_activity as local without a known age' do
    expect(horizon(xip: [700], activity: [[800, false, 5]])).to eq([700, 0])
  end

  it 'treats a transaction whose database is unknown as local' do
    expect(horizon(xip: [700], activity: [[700, nil, 40]])).to eq([700, 40])
  end

  it 'mixes local and foreign transactions' do
    activity = [[600, false, 90_000], [800, true, 300]]
    expect(horizon(xip: [600, 800], activity: activity)).to eq([800, 300])
  end

  it 'matches xid8 values from a later epoch on their 32-bit xid' do
    xid8 = (3 << 32) + 700
    expect(described_class.horizon(xmax: xid8 + 10, xip: [xid8], activity: [[700, false, 1]])).to eq([xid8 + 10, 0])
    expect(described_class.horizon(xmax: xid8 + 10, xip: [xid8], activity: [[700, true, 1]])).to eq([xid8, 1])
  end
end
