# Measures the conversation list Resolved tab at production volume: the page-PAGE query of ConversationFinder (assignee_type
# 'resolved', Conversation.sort_on_last_resolved_at), the list partial's per-row last_non_activity_message lookup, and a whole
# 25-row page (ConversationFinder#perform plus the index.json.jbuilder render), comparing the code before the hotfix (OLD: GROUP BY
# sort, lookup without the json_typeof condition) with the hotfix (NEW: LATERAL sort, lookup with the json_typeof condition), with
# and without the three hotfix indexes.
#
# Usage: POSTGRES_DATABASE=chatwoot_test_hotfix REDIS_URL=redis://localhost:6379/7 RAILS_ENV=test \
#          bundle exec rails runner script/benchmarks/resolved_sort.rb
#
# Everything runs inside one transaction that is rolled back at the end. The hotfix indexes are dropped first when the database
# has them and are created again (the migrations' definitions) for the "+ indexes" measurements. One account gets CONVERSATIONS
# conversations with contacts over 1 + OTHER_INBOXES inboxes (TARGET_RESOLVED resolved in the target inbox), REPORTING_EVENTS
# reporting events (RESOLVED_EVENTS conversation_resolved) and about 2.35 M messages, all bulk-inserted with insert_all. Messages
# get ids in created_at order and a bot_system_message flag written through the model's JSON store coder, i.e. stored as a JSON
# string as in production (an empty hash would be stored as SQL NULL); HEAVY_MESSAGES conversations get 20 k+ messages, three of
# them on the measured page. Only to speed up seeding, the messages user triggers are disabled and the content trigram index is
# dropped inside the transaction. Every measurement runs uncached (rails runner enables the query cache), once to warm up and
# then RUNS times (the OLD page OLD_PAGE_RUNS times); SQL time is the sum of the sql.active_record event durations. One NEW page
# render with the indexes is also broken down by statement.
require 'tmpdir'

abort('Run with RAILS_ENV=test') unless Rails.env.test?
abort('Unset CONVERSATION_RESULTS_PER_PAGE so the finder uses its default page size') if ENV['CONVERSATION_RESULTS_PER_PAGE']
$stdout.sync = true
Rails.logger.level = :info

CONVERSATIONS = 14_000
TARGET_RESOLVED = 4_641
TARGET_UNRESOLVED = { 'open' => 300, 'pending' => 100, 'stand_by' => 100 }.freeze
OTHER_INBOXES = 3
OTHER_RESOLVED_SHARE = 0.85
ARCHIVED_SHARE = 0.1
REPORTING_EVENTS = 709_000
RESOLVED_EVENTS = 164_000
OTHER_EVENT_NAMES = %w[first_response reply_time conversation_opened conversation_bot_handoff conversation_bot_resolved].freeze
MESSAGES_PER_CONVERSATION = 95..225
HEAVY_MESSAGES = [24_000, 22_000, 21_000, 23_000, 20_500].freeze
MESSAGE_TYPE_SHARES = [[0.45, 'incoming'], [0.85, 'outgoing'], [1.0, 'activity']].freeze
BATCH_SIZE = 10_000
PAGE = 135
RUNS = 5
OLD_PAGE_RUNS = 3
RNG = Random.new(42)
NOW = Time.current
OLD_LOOKUP_CONDITION = "content_attributes->>'bot_system_message' = 'true'".freeze
NEW_LOOKUP_CONDITION = "json_typeof(messages.content_attributes) = 'object'".freeze
HOTFIX_INDEXES = {
  'index_reporting_events_on_conv_name_end_time' => 'reporting_events (conversation_id, name, event_end_time)',
  'index_messages_on_conv_id_object_content' => "messages (conversation_id, id DESC) WHERE json_typeof(content_attributes) = 'object'",
  'index_messages_on_conversation_id_and_created_at' => 'messages (conversation_id, created_at)'
}.freeze
PARTIAL_PATH = Rails.root.join('app/views/api/v1/conversations/partials/_conversation.json.jbuilder')
PRELOADER_AVAILABLE = Object.const_defined?('Conversations::ListRowPreloader')
LOOKUP_CONDITION_LINE = /^ *\.where\("#{Regexp.escape(NEW_LOOKUP_CONDITION)}"\)\n/
TYPICAL_MESSAGES = MESSAGES_PER_CONVERSATION.sum / MESSAGES_PER_CONVERSATION.size

# Swaps Conversation.sort_on_last_resolved_at for the pre-hotfix GROUP BY implementation while +enabled+.
module LegacyResolvedSort
  mattr_accessor :enabled, default: false

  def sort_on_last_resolved_at(sort_direction = :desc)
    LegacyResolvedSort.enabled ? legacy_sort(all, sort_direction) : super
  end
end
Conversation.singleton_class.prepend(LegacyResolvedSort)

def say(line = '')
  puts line
end

# Wall-clock duration in milliseconds of the given block.
def measure_ms
  started = Process.clock_gettime(Process::CLOCK_MONOTONIC)
  yield
  (Process.clock_gettime(Process::CLOCK_MONOTONIC) - started) * 1000.0
end

def median(values)
  sorted = values.sort
  sorted[sorted.size / 2]
end

# Runs the block once and returns [wall ms, ms spent in SQL statements, SQL statement count].
def measure_run(&)
  sql = { ms: 0.0, count: 0 }
  counter = lambda do |_name, started, finished, _id, payload|
    next if payload[:name] == 'SCHEMA'

    sql[:ms] += (finished - started) * 1000.0
    sql[:count] += 1
  end
  wall = ActiveSupport::Notifications.subscribed(counter, 'sql.active_record') { measure_ms(&) }
  [wall, sql[:ms], sql[:count]]
end

# Runs the block uncached once to warm up, then +runs+ times, and prints the median wall time, the median time spent in SQL
# and the SQL statement count of the median run.
def timed(label, runs: RUNS, &)
  results = ActiveRecord::Base.uncached do
    yield
    Array.new(runs) { measure_run(&) }
  end
  wall, sql_ms, count = results.sort_by(&:first)[results.size / 2]
  say "#{label.ljust(64)} median #{format('%<ms>9.1f', ms: wall)} ms, SQL #{format('%<ms>9.1f', ms: sql_ms)} ms in #{count} " \
      "statements  (wall runs: #{results.map { |run| run.first.round(1) }.join(', ')})"
end

def explain(conn, label, sql, binds = [])
  plan = ActiveRecord::Base.uncached { conn.exec_query("EXPLAIN (ANALYZE, BUFFERS) #{sql}", 'EXPLAIN', binds).rows.flatten }
  say
  say "EXPLAIN (ANALYZE, BUFFERS) #{label}:"
  say plan.join("\n")
end

# The Resolved tab order before the hotfix: the latest conversation_resolved event of every conversation in the database,
# grouped by conversation, joined to the relation.
def legacy_sort(relation, direction)
  sql_direction = direction.to_s.upcase
  latest_resolved = ReportingEvent.where(name: 'conversation_resolved')
                                  .select('conversation_id, MAX(event_end_time) AS resolved_at')
                                  .group(:conversation_id)
                                  .to_sql
  relation.joins("LEFT JOIN (#{latest_resolved}) latest_resolved ON latest_resolved.conversation_id = conversations.id")
          .order(Arel.sql("GREATEST(latest_resolved.resolved_at, conversations.retention_archived_at) #{sql_direction} NULLS LAST, " \
                          "conversations.updated_at #{sql_direction}"))
end

def random_time_between(from, to)
  from + (RNG.rand * (to - from))
end

def conversation_row(account, inbox, status)
  created_at = random_time_between(NOW - 365.days, NOW - 1.hour)
  updated_at = [created_at + (RNG.rand * 30.days), NOW].min
  archived_at = status == 'resolved' && RNG.rand < ARCHIVED_SHARE ? random_time_between(created_at, updated_at) : nil
  { account_id: account.id, inbox_id: inbox.id, status: Conversation.statuses[status], created_at: created_at, updated_at: updated_at,
    last_activity_at: updated_at, agent_last_seen_at: updated_at, retention_archived_at: archived_at }
end

def conversation_rows(account, target_inbox, other_inboxes)
  rows = Array.new(TARGET_RESOLVED) { conversation_row(account, target_inbox, 'resolved') }
  TARGET_UNRESOLVED.each { |status, count| count.times { rows << conversation_row(account, target_inbox, status) } }
  (CONVERSATIONS - rows.size).times do |i|
    rows << conversation_row(account, other_inboxes[i % other_inboxes.size], RNG.rand < OTHER_RESOLVED_SHARE ? 'resolved' : 'open')
  end
  rows.shuffle(random: RNG)
end

# Inserts the rows in batches and returns the ids in row order.
def insert_returning_ids(model, rows)
  rows.each_slice(BATCH_SIZE).flat_map { |batch| model.insert_all(batch, returning: %w[id]).rows.flatten } # rubocop:disable Rails/SkipsModelValidations
end

# Gives every conversation row its own contact and contact inbox.
def with_contacts(account, rows)
  contacts = rows.map { |row| { account_id: account.id, name: 'bench contact', created_at: row[:created_at], updated_at: row[:created_at] } }
  contact_ids = insert_returning_ids(Contact, contacts)
  contact_inboxes = rows.zip(contact_ids).map do |row, contact_id|
    { contact_id: contact_id, inbox_id: row[:inbox_id], source_id: SecureRandom.uuid, created_at: row[:created_at], updated_at: row[:created_at] }
  end
  contact_inbox_ids = insert_returning_ids(ContactInbox, contact_inboxes)
  rows.each_with_index.map { |row, i| row.merge(contact_id: contact_ids[i], contact_inbox_id: contact_inbox_ids[i]) }
end

# Inserts the conversations and returns them as [{ id:, inbox_id:, created_at:, updated_at: }].
def seed_conversations(account, target_inbox, other_inboxes)
  rows = with_contacts(account, conversation_rows(account, target_inbox, other_inboxes))
  insert_returning_ids(Conversation, rows).zip(rows).map do |id, row|
    { id: id, inbox_id: row[:inbox_id], created_at: row[:created_at], updated_at: row[:updated_at] }
  end
end

def event_row(account, conversation, name)
  ended_at = random_time_between(conversation[:created_at], NOW)
  { name: name, value: RNG.rand(10_000).to_f, value_in_business_hours: nil, account_id: account.id, inbox_id: conversation[:inbox_id],
    user_id: nil, conversation_id: conversation[:id], created_at: ended_at, updated_at: ended_at,
    event_start_time: ended_at - RNG.rand(86_400), event_end_time: ended_at }
end

def seed_reporting_events(account, conversations)
  names = Array.new(RESOLVED_EVENTS, 'conversation_resolved') +
          Array.new(REPORTING_EVENTS - RESOLVED_EVENTS) { |i| OTHER_EVENT_NAMES[i % OTHER_EVENT_NAMES.size] }
  names.shuffle(random: RNG).each_slice(BATCH_SIZE) do |batch|
    ReportingEvent.insert_all(batch.map { |name| event_row(account, conversations.sample(random: RNG), name) }) # rubocop:disable Rails/SkipsModelValidations
  end
end

# Message count per conversation id: MESSAGES_PER_CONVERSATION at random, HEAVY_MESSAGES for three conversations of the measured
# page and two others.
def message_counts(conversations, page_ids)
  counts = conversations.to_h { |conversation| [conversation[:id], RNG.rand(MESSAGES_PER_CONVERSATION)] }
  heavy_ids = page_ids.first(3) + (counts.keys - page_ids).sample(2, random: RNG)
  heavy_ids.zip(HEAVY_MESSAGES).each { |id, count| counts[id] = count }
  counts
end

# Returns the message times (epoch seconds, spread over each conversation's lifetime), their conversation index, and the
# chronological order in which to insert them.
def message_schedule(conversations, counts)
  times = []
  owners = []
  conversations.each_with_index do |conversation, index|
    from = conversation[:created_at].to_f
    span = [conversation[:updated_at].to_f - from, 60.0].max
    counts.fetch(conversation[:id]).times do
      times << (from + (RNG.rand * span))
      owners << index
    end
  end
  [times, owners, (0...times.size).sort_by { |i| times[i] }]
end

def message_row(account, conversation, at)
  roll = RNG.rand
  type = MESSAGE_TYPE_SHARES.find { |limit, _| roll < limit }.last
  content_attributes = { bot_system_message: type == 'outgoing' && RNG.rand < 0.1 }
  { content: 'bench message', account_id: account.id, inbox_id: conversation[:inbox_id], conversation_id: conversation[:id],
    message_type: type, content_type: 'text', private: false, status: 'sent', content_attributes: content_attributes,
    created_at: at, updated_at: at }
end

def seed_messages(conn, account, conversations, counts)
  times, owners, order = message_schedule(conversations, counts)
  conn.execute('ALTER TABLE messages DISABLE TRIGGER USER')
  conn.execute('DROP INDEX IF EXISTS index_messages_on_content')
  order.each_slice(BATCH_SIZE) do |batch|
    rows = batch.map { |i| message_row(account, conversations[owners[i]], Time.zone.at(times[i])) }
    Message.insert_all(rows) # rubocop:disable Rails/SkipsModelValidations
  end
  conn.execute('ALTER TABLE messages ENABLE TRIGGER USER')
end

# Creates the account, its inboxes and an administrator who is a member of the target inbox; returns [account, user, inboxes].
def seed_account
  account = Account.create!(name: "bench-resolved-#{SecureRandom.hex(4)}")
  user = User.new(name: 'bench agent', email: "bench-#{SecureRandom.hex(6)}@example.com", password: 'Password1!')
  user.skip_confirmation!
  user.save!
  AccountUser.create!(account: account, user: user, role: :administrator)
  inboxes = Array.new(OTHER_INBOXES + 1) do |i|
    Inbox.create!(account: account, channel: Channel::Api.create!(account: account), name: "bench inbox #{i}")
  end
  InboxMember.create!(user: user, inbox: inboxes.first)
  Current.account = account
  Current.user = user
  [account, user, inboxes]
end

def toggle_hotfix_indexes(conn, enabled)
  HOTFIX_INDEXES.each do |name, definition|
    conn.execute(enabled ? "CREATE INDEX #{name} ON #{definition}" : "DROP INDEX IF EXISTS #{name}")
  end
  %w[conversations reporting_events messages].each { |table| conn.execute("ANALYZE #{table}") }
end

def volume_lines(conn, target_inbox, page_ids)
  volume = conn.select_one(<<~SQL.squish)
    SELECT (SELECT count(*) FROM conversations) AS conversations,
           (SELECT count(*) FROM conversations WHERE inbox_id = #{target_inbox.id} AND status = 1) AS target_inbox_resolved,
           (SELECT count(*) FROM reporting_events) AS reporting_events,
           (SELECT count(*) FROM reporting_events WHERE name = 'conversation_resolved') AS conversation_resolved_events,
           (SELECT count(*) FROM messages) AS messages
  SQL
  typeof = conn.select_rows('SELECT json_typeof(content_attributes), count(*) FROM messages GROUP BY 1 ORDER BY 1')
  page_counts = Message.unscope(:order).where(conversation_id: page_ids).group(:conversation_id).count.values.sort.reverse
  ["Volume: #{volume.map { |k, v| "#{k}=#{v}" }.join(', ')}", "messages json_typeof(content_attributes): #{typeof.to_h}",
   "messages per page-#{PAGE} conversation: #{page_counts.join(', ')}",
   "Postgres #{conn.select_value('SHOW server_version')}, jit=#{conn.select_value('SHOW jit')}"]
end

# The list partial's `conversation.messages.where(account_id:).last` query (unchanged by the hotfix) for one conversation.
def last_message_sql(conversation)
  conversation.messages.where(account_id: conversation.account_id).reverse_order.limit(1).to_sql
end

# The list partial's last_non_activity_message query for one conversation, before (+legacy+) or after the hotfix.
def lookup_sql(conversation, legacy:)
  relation = conversation.messages.where(account_id: conversation.account_id).non_activity_messages.where.not(OLD_LOOKUP_CONDITION)
  relation = relation.where(NEW_LOOKUP_CONDITION) unless legacy
  relation.limit(1).to_sql
end

# Runs the index action's work for the page: ConversationFinder#perform, the list rows preloader when +preloader+, and the
# index.json.jbuilder render; returns the rendered body.
def render_page(user, params, preloader:)
  result = ConversationFinder.new(user, params).perform
  conversations = result[:conversations]
  list_rows = (Conversations::ListRowPreloader.new(conversations).call if preloader)
  Api::V1::Accounts::ConversationsController.render(
    template: 'api/v1/accounts/conversations/index', formats: [:json],
    assigns: { conversations: conversations, conversations_count: result[:count], list_rows: list_rows }
  )
end

# A view directory holding the list partial as it was before the hotfix (the current one without the json_typeof condition).
def legacy_view_dir
  source = PARTIAL_PATH.read
  legacy = source.sub(LOOKUP_CONDITION_LINE, '')
  abort('Could not derive the pre-hotfix list partial') if legacy == source
  dir = Dir.mktmpdir('resolved_sort_bench')
  FileUtils.mkdir_p(File.join(dir, 'api/v1/conversations/partials'))
  File.write(File.join(dir, 'api/v1/conversations/partials/_conversation.json.jbuilder'), legacy)
  dir
end

# Runs the block with the pre-hotfix sort and list partial.
def with_legacy_code(view_dir)
  controller = Api::V1::Accounts::ConversationsController
  original_paths = controller.view_paths
  controller.prepend_view_path(view_dir)
  LegacyResolvedSort.enabled = true
  yield
ensure
  LegacyResolvedSort.enabled = false
  controller.view_paths = original_paths
end

def seed(conn)
  account, user, inboxes = seed_account
  conversations = seed_conversations(account, inboxes.first, inboxes.drop(1))
  seed_reporting_events(account, conversations)
  conn.execute('ANALYZE conversations')
  conn.execute('ANALYZE reporting_events')
  params = { inbox_id: inboxes.first.id, status: 'resolved', assignee_type: 'resolved', page: PAGE, sort_by: 'last_activity_at_desc' }
  page_ids = ConversationFinder.new(user, params).perform[:conversations].pluck(:id)
  seed_messages(conn, account, conversations, message_counts(conversations, page_ids))
  conn.execute('ANALYZE messages')
  volume_lines(conn, inboxes.first, page_ids).each { |line| say line }
  [user, params, page_ids]
end

def sort_relations(user, params)
  new_relation = ConversationFinder.new(user, params).perform[:conversations]
  [new_relation, legacy_sort(new_relation.unscope(:joins, :order), :desc)]
end

def report_sort_equivalence(new_relation, old_relation)
  say "Page #{PAGE}: OLD and NEW ids identical: #{new_relation.pluck(:id) == old_relation.pluck(:id)}; whole resolved tab order " \
      "identical: #{new_relation.except(:limit, :offset).pluck(:id) == old_relation.except(:limit, :offset).pluck(:id)}"
end

# The heaviest and a typical conversation of the measured page.
def lookup_conversations(page_ids)
  counts = Message.unscope(:order).where(conversation_id: page_ids).group(:conversation_id).count
  heavy_id = counts.max_by { |_, count| count }.first
  typical_id = counts.min_by { |_, count| (count - TYPICAL_MESSAGES).abs }.first
  { "heavy (#{counts[heavy_id]} msgs)" => Conversation.find(heavy_id), "typical (#{counts[typical_id]} msgs)" => Conversation.find(typical_id) }
end

# Times the per-row list queries for the heavy and the typical page conversation.
def time_row_queries(conn, context, include_old:)
  context[:lookups].each do |label, conversation|
    timed("OLD last_non_activity_message lookup, #{label}") { conn.select_all(lookup_sql(conversation, legacy: true)) } if include_old
    timed("NEW last_non_activity_message lookup, #{label}") { conn.select_all(lookup_sql(conversation, legacy: false)) }
    timed("messages.where(account_id:).last, #{label}") { conn.select_all(last_message_sql(conversation)) }
  end
end

def measure_without_indexes(conn, context)
  say "\nWithout the hotfix indexes (production today):"
  timed('OLD sort, page main SELECT') { conn.select_all(context[:old_sql]) }
  timed('NEW sort, page main SELECT') { conn.select_all(context[:new_sql]) }
  time_row_queries(conn, context, include_old: true)
  context[:old_body] = measure_old_page(context)
  timed('NEW whole page (finder + render, per-row lookups)') { render_page(context[:user], context[:params], preloader: false) }
end

# Times the whole page with the pre-hotfix sort and list partial and returns its body.
def measure_old_page(context)
  with_legacy_code(context[:view_dir]) do
    timed('OLD whole page (finder + render, per-row lookups)', runs: OLD_PAGE_RUNS) do
      render_page(context[:user], context[:params], preloader: false)
    end
    render_page(context[:user], context[:params], preloader: false)
  end
end

def measure_with_indexes(conn, context)
  say "\nWith the three hotfix indexes:"
  timed('NEW sort, page main SELECT') { conn.select_all(context[:new_sql]) }
  time_row_queries(conn, context, include_old: false)
  timed('NEW whole page (finder + render, per-row lookups)') { render_page(context[:user], context[:params], preloader: false) }
  context[:new_body] = render_page(context[:user], context[:params], preloader: false)
  return unless PRELOADER_AVAILABLE

  timed('NEW whole page (finder + ListRowPreloader + render)') { render_page(context[:user], context[:params], preloader: true) }
  context[:preloaded_body] = render_page(context[:user], context[:params], preloader: true)
end

# SQL time and statement count per statement shape (numbers and quoted literals masked) of one NEW page render.
def sql_shapes(context)
  shapes = Hash.new { |hash, key| hash[key] = [0.0, 0] }
  counter = lambda do |_name, started, finished, _id, payload|
    shape = shapes[payload[:sql].gsub(/'[^']*'|\b\d+\b/, '?').squish.truncate(140)]
    shape[0] += (finished - started) * 1000.0
    shape[1] += 1
  end
  ActiveRecord::Base.uncached do
    ActiveSupport::Notifications.subscribed(counter, 'sql.active_record') { render_page(context[:user], context[:params], preloader: false) }
  end
  shapes
end

def report_sql_breakdown(context)
  say 'Top statements of one NEW page render by SQL time:'
  sql_shapes(context).sort_by { |_, (ms, _)| -ms }.first(5).each do |sql, (ms, count)|
    say format('%<ms>9.1f ms %<count>4d x  %<sql>s', ms: ms, count: count, sql: sql)
  end
end

# The ListRowPreloader last non-activity query issued for the page, as [sql, binds].
def preloader_query(context)
  captured = []
  capture = ->(*, payload) { captured << payload if payload[:sql].include?('MAX(messages.id)') }
  ActiveSupport::Notifications.subscribed(capture, 'sql.active_record') { render_page(context[:user], context[:params], preloader: true) }
  captured.first.values_at(:sql, :binds)
end

def explain_all(conn, context, with_indexes:)
  heavy = context[:lookups].values.first
  if with_indexes
    explain(conn, 'NEW sort page main SELECT + indexes', context[:new_sql])
    explain(conn, 'NEW last_non_activity_message lookup, heavy conversation + indexes', lookup_sql(heavy, legacy: false))
    explain(conn, 'ListRowPreloader last non-activity query, page + indexes', *preloader_query(context)) if PRELOADER_AVAILABLE
    explain(conn, "partial's last message query (`.last`), heavy conversation + indexes", last_message_sql(heavy))
  else
    explain(conn, "partial's last message query (`.last`), heavy conversation, without indexes", last_message_sql(heavy))
    explain(conn, 'OLD sort page main SELECT', context[:old_sql])
    explain(conn, 'NEW sort page main SELECT without indexes', context[:new_sql])
    explain(conn, 'OLD last_non_activity_message lookup, heavy conversation', lookup_sql(heavy, legacy: true))
    explain(conn, 'NEW last_non_activity_message lookup, heavy conversation, without indexes', lookup_sql(heavy, legacy: false))
  end
end

def report_bodies(context)
  rows = JSON.parse(context[:new_body]).dig('data', 'payload')
  say "\nRendered page: #{rows.size} rows, #{rows.count { |row| row['last_non_activity_message'] }} with a last_non_activity_message"
  say "OLD and NEW page bodies byte-identical: #{context[:old_body] == context[:new_body]}"
  say "NEW body with and without ListRowPreloader byte-identical: #{context[:preloaded_body] == context[:new_body]}" if PRELOADER_AVAILABLE
end

def run_benchmark(conn)
  toggle_hotfix_indexes(conn, false)
  started = Process.clock_gettime(Process::CLOCK_MONOTONIC)
  user, params, page_ids = seed(conn)
  say "Seeded in #{(Process.clock_gettime(Process::CLOCK_MONOTONIC) - started).round} s (rolled back at the end)"
  new_relation, old_relation = sort_relations(user, params)
  report_sort_equivalence(new_relation, old_relation)
  context = { user: user, params: params, new_sql: new_relation.to_sql, old_sql: old_relation.to_sql,
              lookups: lookup_conversations(page_ids), view_dir: legacy_view_dir }
  measure_without_indexes(conn, context)
  toggle_hotfix_indexes(conn, true)
  measure_with_indexes(conn, context)
  report_sql_breakdown(context)
  report_bodies(context)
  explain_all(conn, context, with_indexes: true)
  toggle_hotfix_indexes(conn, false)
  explain_all(conn, context, with_indexes: false)
end

conn = ActiveRecord::Base.connection
ActiveRecord::Base.transaction do
  conn.execute("SET LOCAL statement_timeout = '900s'")
  run_benchmark(conn)
  raise ActiveRecord::Rollback
end
