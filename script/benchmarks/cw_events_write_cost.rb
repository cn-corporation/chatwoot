# Measures the write overhead of the cw_events_* triggers.
#
# Usage: REDIS_URL=redis://localhost:6379/5 RAILS_ENV=test bundle exec rails runner script/benchmarks/cw_events_write_cost.rb
#
# Everything runs inside one transaction that is rolled back at the end. Conversations are seeded as realistic rows with ~2 KB of
# custom_attributes + additional_attributes.
#
# Primary signal (gate): for every case the statement ActiveRecord issues is replayed through EXPLAIN (ANALYZE, FORMAT JSON) with the
# triggers enabled; Postgres reports the execution time of each trigger, which is immune to machine noise. The gate is a mean of at most
# GATE_MS milliseconds of cw_events_* trigger time per write.
#
# Secondary signal: app-level A/B with fresh data per round, triggers ON/OFF in ABBA order (5 rounds per mode) after one discarded
# warm-up per mode. Its extra cost per operation is also judged against GATE_MS but is sensitive to machine load.
abort('Run with RAILS_ENV=test') unless Rails.env.test?

ENV['CONVERSATION_MESSAGE_PER_MINUTE_LIMIT'] = '1000000'

GATE_MS = 1.0
ORDER = [true, false, false, true, true, false, false, true, true, false].freeze
MESSAGE_COUNT = 2000
PRIORITY_COUNT = 2000
HEAVY_UPDATE_COUNT = 500
HEAVY_PAYLOAD_BYTES = 200 * 1024
EXPLAIN_RUNS = { messages: 200, conversations: 200, heavy: 100 }.freeze
PRIORITIES = %w[high low].freeze
STATUSES = %w[delivered read sent].freeze
ATTRIBUTE_FIELDS = 16
CONVERSATION_ATTRIBUTES = {
  additional_attributes: Array.new(ATTRIBUTE_FIELDS) { |i| ["browser_field_#{i}", "agent-#{i}-#{'a' * 48}"] }.to_h,
  custom_attributes: Array.new(ATTRIBUTE_FIELDS) { |i| ["crm_field_#{i}", "value-#{i}-#{'c' * 48}"] }.to_h
}.freeze

conn = ActiveRecord::Base.connection

TRIGGERS = conn.select_rows(<<~SQL.squish).freeze
  SELECT c.relname, t.tgname
  FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
  WHERE t.tgname LIKE 'cw\\_events\\_%' AND NOT t.tgisinternal
  ORDER BY t.tgname
SQL

abort('No cw_events_* triggers found') if TRIGGERS.empty?

# Enables or disables every cw_events_* trigger.
def toggle_triggers(conn, enabled)
  verb = enabled ? 'ENABLE' : 'DISABLE'
  TRIGGERS.each { |table, name| conn.execute("ALTER TABLE #{conn.quote_table_name(table)} #{verb} TRIGGER #{conn.quote_column_name(name)}") }
end

# Wall-clock duration in milliseconds of the given block.
def measure_ms
  started = Process.clock_gettime(Process::CLOCK_MONOTONIC)
  yield
  (Process.clock_gettime(Process::CLOCK_MONOTONIC) - started) * 1000.0
end

def median(values)
  values.sort[values.size / 2]
end

def percentile(values, fraction)
  values.sort[((values.size - 1) * fraction).round]
end

def mean(values)
  values.sum / values.size
end

def ms(value)
  format('%<value>.3f', value: value)
end

def inline_binds(payload)
  binds = payload[:type_casted_binds]
  binds = binds.call if binds.respond_to?(:call)
  connection = ActiveRecord::Base.connection
  payload[:sql].gsub(/\$(\d+)/) { connection.quote(binds[Regexp.last_match(1).to_i - 1]) }
end

# Runs the block and returns the SQL statements matching the pattern with their bind values inlined.
def capture_sql(pattern)
  captured = []
  subscriber = ActiveSupport::Notifications.subscribe('sql.active_record') do |*, payload|
    captured << inline_binds(payload) if payload[:sql].match?(pattern)
  end
  yield
  captured
ensure
  ActiveSupport::Notifications.unsubscribe(subscriber)
end

# Returns { trigger name => milliseconds } for the cw_events_* triggers fired by the statement, as reported by EXPLAIN ANALYZE.
# Runs uncached: the executor-enabled query cache would otherwise replay identical statements instead of executing them.
def explain_trigger_times(conn, sql)
  plan = conn.uncached { conn.select_value("EXPLAIN (ANALYZE, FORMAT JSON) #{sql}") }
  plan = JSON.parse(plan) if plan.is_a?(String)
  triggers = plan.first['Triggers'] || []
  triggers.select { |t| t['Trigger Name'].start_with?('cw_events_') }.to_h { |t| [t['Trigger Name'], t['Time']] }
end

# Runs the case's sample through the models on fresh state and returns the statements matching the case's pattern. Aborts when
# none matched, so the gate cannot pass on an empty sample.
def sample_statements(kase)
  state = kase[:setup].call
  statements = capture_sql(kase[:pattern]) { kase[:sample].call(state) }
  return statements unless statements.empty?

  abort("FAIL: no statement matching #{kase[:pattern].inspect} was captured for '#{kase[:name]}'")
end

# Returns the cw_events_* trigger times of one EXPLAIN ANALYZE run of the statement. Aborts unless the case's expected trigger
# appears in Triggers[], so the gate can never pass vacuously.
def explain_fired(conn, kase, sql)
  sample = explain_trigger_times(conn, sql)
  return sample if sample.key?(kase[:trigger])

  abort("FAIL: #{kase[:trigger]} did not appear in EXPLAIN ANALYZE Triggers[] for '#{kase[:name]}' (got #{sample.keys.inspect})")
end

# Replays the statements captured from a sample of real model calls through EXPLAIN ANALYZE with the triggers enabled. One warm-up
# statement is discarded. Every statement must fire the case's expected trigger. Returns per-trigger samples and the per-statement total.
def explain_case(conn, kase)
  toggle_triggers(conn, true)
  statements = sample_statements(kase)
  explain_fired(conn, kase, statements.first)
  runs = EXPLAIN_RUNS.fetch(kase[:explain_key])
  samples = Array.new(runs) { |i| explain_fired(conn, kase, statements[i % statements.size]) }
  per_trigger = samples.flat_map(&:to_a).group_by(&:first).transform_values { |pairs| pairs.map(&:last) }
  { runs: runs, per_trigger: per_trigger, totals: samples.map { |s| s.values.sum } }
end

# Runs a case: setup builds fresh state for every round and work receives it. Order is ORDER after a discarded warm-up per mode.
def run_case(conn, kase)
  [true, false].each do |enabled|
    toggle_triggers(conn, enabled)
    kase[:work].call(kase[:setup].call)
  end
  timings = { true => [], false => [] }
  ORDER.each do |enabled|
    toggle_triggers(conn, enabled)
    state = kase[:setup].call
    timings[enabled] << measure_ms { kase[:work].call(state) }
  end
  on = median(timings[true])
  off = median(timings[false])
  { on: on, off: off, ratio: on / off, extra_ms_per_op: (on - off) / kase[:ops], raw_on: timings[true], raw_off: timings[false] }
end

def seed_conversation
  account = Account.create!(name: "bench-#{SecureRandom.hex(4)}")
  channel = Channel::Api.create!(account: account)
  inbox = Inbox.create!(account: account, channel: channel, name: 'bench inbox')
  contact = Contact.create!(account: account, name: 'bench contact')
  contact_inbox = ContactInbox.create!(contact: contact, inbox: inbox, source_id: SecureRandom.uuid)
  conversation = Conversation.create!(account: account, inbox: inbox, contact: contact, contact_inbox: contact_inbox, **CONVERSATION_ATTRIBUTES)
  [account, inbox, conversation]
end

def seed_heavy_message
  account, inbox, conversation = seed_conversation
  Message.create!(
    account: account, inbox: inbox, conversation: conversation, message_type: :incoming, content: 'heavy',
    content_attributes: { email: { html_content: { full: 'x' * HEAVY_PAYLOAD_BYTES } } }
  )
end

def create_message(account, inbox, conversation, index)
  Message.create!(account: account, inbox: inbox, conversation: conversation, message_type: :incoming, content: "bench message #{index}")
end

def message_create_case
  {
    name: 'Message.create! x2000', ops: MESSAGE_COUNT, explain_key: :messages, pattern: /\AINSERT INTO "messages"/,
    trigger: 'cw_events_messages_tr',
    setup: -> { seed_conversation },
    sample: ->((account, inbox, conversation)) { create_message(account, inbox, conversation, 0) },
    work: ->((account, inbox, conversation)) { MESSAGE_COUNT.times { |i| create_message(account, inbox, conversation, i) } }
  }
end

def conversation_priority_case
  {
    name: 'Conversation#update!(priority:) x2000, ~2KB custom_attributes + additional_attributes', ops: PRIORITY_COUNT,
    explain_key: :conversations,
    pattern: /\AUPDATE "conversations" SET .*"priority"/, trigger: 'cw_events_conversations_tr',
    setup: -> { seed_conversation.last },
    sample: ->(conversation) { PRIORITIES.each { |priority| conversation.update!(priority: priority) } },
    work: ->(conversation) { PRIORITY_COUNT.times { |i| conversation.update!(priority: PRIORITIES[i % 2]) } }
  }
end

def heavy_message_status_case
  {
    name: 'Message#update!(status:) x500, ~200KB content_attributes', ops: HEAVY_UPDATE_COUNT, explain_key: :heavy,
    pattern: /\AUPDATE "messages" SET .*"status"/, trigger: 'cw_events_messages_tr',
    setup: -> { seed_heavy_message },
    sample: ->(heavy) { STATUSES.each { |status| heavy.update!(status: status) } },
    work: ->(heavy) { HEAVY_UPDATE_COUNT.times { |i| heavy.update!(status: STATUSES[i % 3]) } }
  }
end

def cases
  [message_create_case, conversation_priority_case, heavy_message_status_case]
end

results = {}

begin
  ActiveRecord::Base.transaction do
    cw_events_before = conn.select_value('SELECT count(*) FROM cw_events').to_i

    cases.each do |kase|
      results[kase[:name]] = { explain: explain_case(conn, kase), ab: run_case(conn, kase) }
    end

    events_written = conn.select_value('SELECT count(*) FROM cw_events').to_i - cw_events_before
    puts "cw_events rows written inside the benchmark transaction (rolled back): #{events_written}"
    raise ActiveRecord::Rollback
  end
ensure
  toggle_triggers(conn, true)
end

def print_explain(explain)
  puts "  Trigger time per statement (EXPLAIN ANALYZE, #{explain[:runs]} statements, one warm-up discarded):"
  explain[:per_trigger].each do |name, times|
    puts "    #{name.ljust(34)} mean #{ms(mean(times))}  p50 #{ms(median(times))}  p95 #{ms(percentile(times, 0.95))}  max #{ms(times.max)}  ms"
  end
  total = mean(explain[:totals])
  puts "    total cw_events_* time per write: mean #{ms(total)} ms  (gate <= #{GATE_MS} ms)  #{total <= GATE_MS ? 'PASS' : 'FAIL'}"
  total <= GATE_MS
end

def print_mode(label, median_ms, runs)
  rounded = runs.map { |value| value.round(1) }.join(', ')
  puts "    #{label} median #{ms(median_ms)} ms  min #{ms(runs.min)}  max #{ms(runs.max)}  (runs: #{rounded})"
end

def print_ab(result)
  puts '  App-level A/B (secondary, sensitive to machine load, 5 rounds per mode):'
  print_mode('ON ', result[:on], result[:raw_on])
  print_mode('OFF', result[:off], result[:raw_off])
  puts "    ratio ON/OFF #{ms(result[:ratio])} (informational)"
  pass = result[:extra_ms_per_op] <= GATE_MS
  puts "    extra cost per operation #{ms(result[:extra_ms_per_op])} ms  (gate <= #{GATE_MS} ms)  #{pass ? 'PASS' : 'FAIL'}"
  pass
end

puts
puts "Triggers under test: #{TRIGGERS.size}"
puts "Seeded conversation attributes: #{CONVERSATION_ATTRIBUTES.values.sum { |value| value.to_json.bytesize }} bytes of JSON"
primary = true
secondary = true
results.each do |name, r|
  puts name
  primary &&= print_explain(r[:explain])
  secondary &&= print_ab(r[:ab])
end
puts "PRIMARY (per-trigger time, gate): #{primary ? 'PASS' : 'FAIL'}"
puts "SECONDARY (app-level A/B extra cost): #{secondary ? 'PASS' : 'FAIL'}"
puts "OVERALL: #{primary ? 'PASS' : 'FAIL'}"
