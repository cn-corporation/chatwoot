# Measures GET /api/v1/accounts/:account_id/conversations/:id/messages (Api::V1::Accounts::Conversations::MessagesController#index)
# at production volume, through the full Rack stack (ActionDispatch::Integration::Session, api_access_token auth).
#
# Usage: POSTGRES_DATABASE=chatwoot_test_msgs REDIS_URL=redis://localhost:6379/9 RAILS_ENV=test \
#          bundle exec rails runner script/benchmarks/messages_index.rb
#
# Requests are served with production-like runtime settings (no per-request reload check, cached template lookup).
# Everything runs inside one transaction that is rolled back at the end; the blob files written to the disk service are deleted
# afterwards. One account gets CONVERSATIONS background conversations (MESSAGES_PER_CONVERSATION messages each) plus two heavy
# conversations of HEAVY_MESSAGES messages: TARGET (active from a year ago until now) and DORMANT (its last message a month ago).
# All about 2.3 M messages are bulk-inserted with insert_all in created_at order, so ids follow created_at and every conversation's
# rows are spread over the whole heap as in production. The heavy conversations mix incoming (contact), outgoing (agents and an
# agent bot), private notes and activity messages; ATTACHMENT_SHARE of the TARGET's non-activity messages carry an image or a PDF
# whose blob file really exists on the disk service; the contact and one agent have avatars. Only to speed up seeding, the
# messages user triggers are disabled and the content trigram index is dropped inside the transaction.
#
# Three phases run on the same data: OLD (the code before this change, neither HOTFIX_INDEX - migration 20261202120200 of the
# conversation-list hotfix - nor NEW_INDEX - migration 20261202130000 of this change), HOTFIX (old code, HOTFIX_INDEX only) and
# NEW (current code, both indexes). Every request runs once to warm up and then RUNS times with an empty query cache; the median
# wall time, the SQL statement count (executed / served from the query cache) and the OnlineStatusTracker Redis calls are printed,
# then the slowest statement of one request and the page query (the messages SELECT) with EXPLAIN (ANALYZE, BUFFERS). The response
# bodies of the three phases are compared byte for byte.
# A last phase commits a small conversation (deleted again afterwards: every row above the per-table id watermark taken before)
# and times the latest-page request while a second connection holds the conversation row lock, OLD (index locks the row) vs NEW.
require 'zlib'

abort('Run with RAILS_ENV=test') unless Rails.env.test?
$stdout.sync = true
Rails.logger.level = :info

CONVERSATIONS = 14_000
MESSAGES_PER_CONVERSATION = 95..225
HEAVY_MESSAGES = 11_000
TARGET_SPAN = [365.days, 2.minutes].freeze
DORMANT_SPAN = [400.days, 30.days].freeze
HEAVY_TYPE_SHARES = [[0.45, :incoming], [0.80, :outgoing], [0.85, :bot], [0.92, :private], [1.0, :activity]].freeze
BACKGROUND_TYPES = [0, 0, 1, 1, 2].freeze
ATTACHMENT_SHARE = 0.1
PDF_SHARE = 0.3
DEEP_OFFSET = 9_000
BATCH_SIZE = 10_000
RUNS = 5
RNG = Random.new(7)
NOW = Time.current
LOCK_DEMO_MESSAGES = 40
LOCK_HOLD = 0.3
HOTFIX_INDEX = ['index_messages_on_conversation_id_and_created_at', 'messages (conversation_id, created_at)'].freeze
NEW_INDEX = ['index_messages_on_conversation_id_and_id', 'messages (conversation_id, id)'].freeze
PHASES = [['OLD', true, []], ['HOTFIX', true, [HOTFIX_INDEX]], ['NEW', false, [HOTFIX_INDEX, NEW_INDEX]]].freeze
PAGE_SIZE = 20

# Restores the code before this change while +enabled+: MessageFinder's relation without the file/blob, inbox and account_users
# preloads, and the index action holding the conversation row lock (SupportWorkflowLock) while it runs.
module LegacyCode
  mattr_accessor :enabled, default: false

  # MessageFinder#conversation_messages before this change.
  module Finder
    private

    def conversation_messages
      return super unless LegacyCode.enabled

      scope = @conversation.messages
      scope = scope.support if @params[:support_only].present?
      scope.includes(:attachments, :sender, sender: { avatar_attachment: [:blob] })
    end
  end

  # Every action of the controller locked the conversation row before this change.
  module Lock
    private

    def lock_support_workflow?
      LegacyCode.enabled || super
    end
  end
end
MessageFinder.prepend(LegacyCode::Finder)
Api::V1::Accounts::Conversations::MessagesController.prepend(LegacyCode::Lock)

def say(line = '')
  puts line
end

def median(values)
  values.sort[values.size / 2]
end

def random_time_between(from, to)
  from + (RNG.rand * (to - from))
end

# A valid grayscale PNG of the given size.
def png_bytes(width, height)
  chunk = ->(type, data) { [data.bytesize].pack('N') + type + data + [Zlib.crc32(type + data)].pack('N') }
  raw = Array.new(height) { "\x00#{(0...width).map { |x| (x * 255 / width).chr }.join}" }.join
  "\x89PNG\r\n\x1a\n".b + chunk.call('IHDR', [width, height, 8, 0, 0, 0, 0].pack('NNCCCCC')) +
    chunk.call('IDAT', Zlib::Deflate.deflate(raw)) + chunk.call('IEND', '')
end

PDF_BYTES = "%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [] /Count 0 >> endobj\n" \
            "trailer << /Root 1 0 R >>\n%%EOF\n".b
PNG_BYTES = png_bytes(64, 48)

# Uploads +bytes+ to the disk service under a fresh key and returns the active_storage_blobs row.
def upload_blob(bytes, filename, content_type, metadata, uploaded)
  key = ActiveStorage::Blob.generate_unique_secure_token
  checksum = OpenSSL::Digest::MD5.base64digest(bytes)
  ActiveStorage::Blob.service.upload(key, StringIO.new(bytes), checksum: checksum)
  uploaded << key
  { key: key, filename: filename, content_type: content_type, metadata: metadata, byte_size: bytes.bytesize,
    checksum: checksum, created_at: NOW, service_name: ActiveStorage::Blob.service.name }
end

def image_blob(uploaded)
  upload_blob(PNG_BYTES, "receipt-#{RNG.rand(10**6)}.png", 'image/png', { identified: true, width: 64, height: 48, analyzed: true }, uploaded)
end

def pdf_blob(uploaded)
  upload_blob(PDF_BYTES, "receipt-#{RNG.rand(10**6)}.pdf", 'application/pdf', { identified: true, analyzed: true }, uploaded)
end

# Inserts the rows in batches and returns the ids in row order.
def insert_returning_ids(model, rows)
  rows.each_slice(BATCH_SIZE).flat_map { |batch| model.insert_all(batch, returning: %w[id]).rows.flatten } # rubocop:disable Rails/SkipsModelValidations
end

def attach_blobs(record_type, name, record_ids, blob_rows)
  blob_ids = insert_returning_ids(ActiveStorage::Blob, blob_rows)
  rows = record_ids.zip(blob_ids).map do |record_id, blob_id|
    { name: name, record_type: record_type, record_id: record_id, blob_id: blob_id, created_at: NOW }
  end
  ActiveStorage::Attachment.insert_all(rows) # rubocop:disable Rails/SkipsModelValidations
end

def create_agent(account, name, role)
  user = User.new(name: name, email: "bench-#{SecureRandom.hex(6)}@example.com", password: 'Password1!')
  user.skip_confirmation!
  user.save!
  AccountUser.create!(account: account, user: user, role: role)
  user
end

# Creates the account, the inbox, three agents (the first an administrator who makes the requests) and an agent bot.
def seed_account(uploaded)
  account = Account.create!(name: "bench-messages-#{SecureRandom.hex(4)}")
  agents = [create_agent(account, 'bench admin', :administrator), create_agent(account, 'bench agent 2', :agent),
            create_agent(account, 'bench agent 3', :agent)]
  attach_blobs('User', 'avatar', [agents[1].id], [image_blob(uploaded)])
  inbox = Inbox.create!(account: account, channel: Channel::Api.create!(account: account), name: 'bench inbox')
  agents.each { |agent| InboxMember.create!(user: agent, inbox: inbox) }
  bot = AgentBot.create!(name: 'bench bot', account: account)
  { account: account, agents: agents, inbox: inbox, bot: bot }
end

def conversation_row(ctx, created_at, updated_at)
  { account_id: ctx[:account].id, inbox_id: ctx[:inbox].id, status: 0, created_at: created_at, updated_at: updated_at,
    last_activity_at: updated_at, agent_last_seen_at: updated_at, assignee_id: ctx[:agents].first.id }
end

# Gives every conversation row its own contact and contact inbox.
def with_contacts(ctx, rows)
  contacts = rows.map { |row| { account_id: ctx[:account].id, name: 'bench contact', created_at: row[:created_at], updated_at: row[:created_at] } }
  contact_ids = insert_returning_ids(Contact, contacts)
  contact_inboxes = rows.zip(contact_ids).map do |row, contact_id|
    { contact_id: contact_id, inbox_id: ctx[:inbox].id, source_id: SecureRandom.uuid, created_at: row[:created_at], updated_at: row[:created_at] }
  end
  contact_inbox_ids = insert_returning_ids(ContactInbox, contact_inboxes)
  rows.each_with_index.map { |row, i| row.merge(contact_id: contact_ids[i], contact_inbox_id: contact_inbox_ids[i]) }
end

# [first message time, last message time, message count] of the two heavy conversations (TARGET, DORMANT) and the background ones.
def conversation_specs
  heavy = [TARGET_SPAN, DORMANT_SPAN].map { |from, to| [NOW - from, NOW - to, HEAVY_MESSAGES] }
  heavy + Array.new(CONVERSATIONS) do
    from = random_time_between(NOW - 365.days, NOW - 1.hour)
    [from, [from + (RNG.rand * 30.days), NOW].min, RNG.rand(MESSAGES_PER_CONVERSATION)]
  end
end

# Inserts the conversations of conversation_specs; returns [{ id:, contact_id:, from:, to:, count: }] with the heavy ones first.
def seed_conversations(ctx)
  specs = conversation_specs
  rows = with_contacts(ctx, specs.map { |from, to, _| conversation_row(ctx, from, to) })
  insert_returning_ids(Conversation, rows).each_with_index.map do |id, i|
    { id: id, contact_id: rows[i][:contact_id], from: specs[i][0], to: specs[i][1], count: specs[i][2] }
  end
end

# Message times (epoch seconds) spread over each conversation's lifetime, their conversation index and the chronological order.
def message_schedule(conversations)
  times = []
  owners = []
  conversations.each_with_index do |conversation, index|
    from = conversation[:from].to_f
    span = [conversation[:to].to_f - from, 60.0].max
    conversation[:count].times do
      times << (from + (RNG.rand * span))
      owners << index
    end
  end
  [times, owners, (0...times.size).sort_by { |i| times[i] }]
end

def background_message(ctx, conversation, at)
  { content: 'bench message', account_id: ctx[:account].id, inbox_id: ctx[:inbox].id, conversation_id: conversation[:id],
    message_type: BACKGROUND_TYPES[RNG.rand(BACKGROUND_TYPES.size)], content_type: 0, private: false, status: 0,
    content_attributes: nil, sender_type: nil, sender_id: nil, created_at: at, updated_at: at }
end

def heavy_content_attributes
  roll = RNG.rand
  return { 'translations' => { 'ru' => 'перевод сообщения' } } if roll < 0.04
  return { 'deleted' => true } if roll < 0.05
  return { 'in_reply_to_external_id' => RNG.rand(10**6).to_s } if roll < 0.08

  nil
end

def heavy_sender(ctx, conversation, kind)
  case kind
  when :incoming then ['Contact', conversation[:contact_id]]
  when :bot then ['AgentBot', ctx[:bot].id]
  when :activity then [nil, nil]
  else ['User', ctx[:agents][RNG.rand(ctx[:agents].size)].id]
  end
end

def heavy_message(ctx, conversation, at)
  roll = RNG.rand
  kind = HEAVY_TYPE_SHARES.find { |limit, _| roll < limit }.last
  sender_type, sender_id = heavy_sender(ctx, conversation, kind)
  content = kind == :activity ? 'Conversation was marked resolved by bench agent' : "message #{'lorem ipsum ' * RNG.rand(1..30)}".strip
  { content: content, account_id: ctx[:account].id, inbox_id: ctx[:inbox].id, conversation_id: conversation[:id],
    message_type: { incoming: 0, activity: 2 }.fetch(kind, 1), content_type: 0, private: kind == :private, status: 0,
    content_attributes: heavy_content_attributes,
    sender_type: sender_type, sender_id: sender_id, created_at: at, updated_at: at }
end

def message_row(ctx, conversation, heavy, at)
  heavy ? heavy_message(ctx, conversation, at) : background_message(ctx, conversation, at)
end

# Inserts all messages in created_at order and returns { conversation_id => [message ids in created_at order] } for the heavy ones.
def seed_messages(conn, ctx, conversations)
  times, owners, order = message_schedule(conversations)
  heavy_ids = conversations.first(2).to_h { |conversation| [conversation[:id], []] }
  conn.execute('ALTER TABLE messages DISABLE TRIGGER USER')
  conn.execute('DROP INDEX IF EXISTS index_messages_on_content')
  order.each_slice(BATCH_SIZE) do |batch|
    rows = batch.map { |i| message_row(ctx, conversations[owners[i]], owners[i] < 2, Time.zone.at(times[i])) }
    Message.insert_all(rows, returning: %w[id conversation_id]).rows.each do |id, conversation_id| # rubocop:disable Rails/SkipsModelValidations
      heavy_ids[conversation_id]&.push(id)
    end
  end
  conn.execute('ALTER TABLE messages ENABLE TRIGGER USER')
  heavy_ids
end

def attachment_row(ctx, message_id, pdf)
  { message_id: message_id, account_id: ctx[:account].id, file_type: pdf ? 3 : 0, extension: pdf ? 'pdf' : 'png', created_at: NOW, updated_at: NOW }
end

# Gives ATTACHMENT_SHARE of the conversation's non-activity messages an image or a PDF (some images come in pairs); returns the
# ids of the messages with attachments.
def seed_attachments(ctx, message_ids, uploaded)
  candidates = Message.unscoped.where(id: message_ids).where.not(message_type: 2).pluck(:id)
  attachment_rows = []
  blob_rows = []
  candidates.select { RNG.rand < ATTACHMENT_SHARE }.each do |message_id|
    pdf = RNG.rand < PDF_SHARE
    (pdf || RNG.rand > 0.1 ? 1 : 2).times do
      attachment_rows << attachment_row(ctx, message_id, pdf)
      blob_rows << (pdf ? pdf_blob(uploaded) : image_blob(uploaded))
    end
  end
  attach_blobs('Attachment', 'file', insert_returning_ids(Attachment, attachment_rows), blob_rows)
  attachment_rows.pluck(:message_id).to_set
end

def volume_lines(conn, target_id)
  volume = conn.select_one(<<~SQL.squish)
    SELECT (SELECT count(*) FROM conversations) AS conversations, (SELECT count(*) FROM messages) AS messages,
           (SELECT count(*) FROM messages WHERE conversation_id = #{target_id}) AS target_messages,
           (SELECT count(*) FROM attachments) AS target_attachments, pg_size_pretty(pg_relation_size('messages')) AS messages_heap
  SQL
  ["Volume: #{volume.map { |k, v| "#{k}=#{v}" }.join(', ')}",
   "Postgres #{conn.select_value('SHOW server_version')}, jit=#{conn.select_value('SHOW jit')}, " \
   "shared_buffers=#{conn.select_value('SHOW shared_buffers')}, random_page_cost=#{conn.select_value('SHOW random_page_cost')}"]
end

def seed(conn, uploaded)
  ctx = seed_account(uploaded)
  conversations = seed_conversations(ctx)
  target, dormant = conversations.first(2)
  attach_blobs('Contact', 'avatar', [target[:contact_id]], [image_blob(uploaded)])
  heavy_ids = seed_messages(conn, ctx, conversations)
  with_attachments = seed_attachments(ctx, heavy_ids[target[:id]], uploaded)
  conn.execute('ANALYZE')
  volume_lines(conn, target[:id]).each { |line| say line }
  ctx.merge(target: Conversation.find(target[:id]), dormant: Conversation.find(dormant[:id]), heavy_ids: heavy_ids,
            with_attachments: with_attachments)
end

# [before= id, attachment count] of the TARGET's scroll-up page holding the most attachments (a burst of receipts).
def receipt_page(ids, with_attachments)
  counts = ids.each_cons(PAGE_SIZE).map { |window| window.count { |id| with_attachments.include?(id) } }.first(ids.size - PAGE_SIZE)
  index = counts.each_index.max_by { |i| [counts[i], i] }
  [ids[index + PAGE_SIZE], counts[index]]
end

# The dashboard's requests on the TARGET conversation: label => [conversation, params].
def target_scenarios(ctx)
  ids = ctx[:heavy_ids][ctx[:target].id]
  receipt_before, receipts = receipt_page(ids, ctx[:with_attachments])
  {
    'target latest page (no params)' => [ctx[:target], {}],
    'target open (before=newest id)' => [ctx[:target], { before: ids.last }],
    "target deep before= (#{DEEP_OFFSET} newer msgs)" => [ctx[:target], { before: ids[-DEEP_OFFSET] }],
    'target after= (sync, 30 newer msgs)' => [ctx[:target], { after: ids[-31] }],
    'target between (after=+before=)' => [ctx[:target], { after: ids[-60], before: ids.last }],
    "target receipts page (#{receipts} attachments)" => [ctx[:target], { before: receipt_before }]
  }
end

# The requests to measure: label => [conversation, params]; "export" is chatwoot-extra's conversation export paging.
def scenarios(ctx)
  dormant_ids = ctx[:heavy_ids][ctx[:dormant].id]
  export = { filter_internal_messages: true, sort_by_id: true, support_only: true }
  target_scenarios(ctx).merge(
    'dormant latest page (no params)' => [ctx[:dormant], {}],
    'dormant deep before=' => [ctx[:dormant], { before: dormant_ids[-DEEP_OFFSET] }],
    'export first page (sort_by_id)' => [ctx[:target], export],
    'dormant export first page (sort_by_id)' => [ctx[:dormant], export],
    'export deep before= (sort_by_id)' => [ctx[:target], export.merge(before: ctx[:heavy_ids][ctx[:target].id][-DEEP_OFFSET])]
  )
end

# Counts OnlineStatusTracker Redis lookups.
module PresenceCounter
  mattr_accessor :calls, default: 0

  def get_presence(*)
    PresenceCounter.calls += 1
    super
  end

  def get_status(*)
    PresenceCounter.calls += 1
    super
  end
end
OnlineStatusTracker.singleton_class.prepend(PresenceCounter)

# A sql.active_record subscriber appending every statement to +events+.
def sql_collector(events)
  lambda do |_name, started, finished, _id, payload|
    next if %w[SCHEMA TRANSACTION].include?(payload[:name])

    events << { ms: (finished - started) * 1000.0, sql: payload[:sql], binds: payload[:type_casted_binds], cached: payload[:cached] }
  end
end

def successful_body(response)
  abort("HTTP #{response.status}: #{response.body.truncate(300)}") unless response.status == 200
  response.body
end

# Performs one request with an empty query cache and returns [body, wall ms, events].
def perform_request(session, ctx, conversation, params)
  path = "/api/v1/accounts/#{ctx[:account].id}/conversations/#{conversation.display_id}/messages"
  headers = { 'api_access_token' => ctx[:agents].first.access_token.token }
  events = []
  collector = sql_collector(events)
  ActiveRecord::Base.connection.clear_query_cache
  PresenceCounter.calls = 0
  started = Process.clock_gettime(Process::CLOCK_MONOTONIC)
  ActiveSupport::Notifications.subscribed(collector, 'sql.active_record') { session.get(path, params: params, headers: headers) }
  wall = (Process.clock_gettime(Process::CLOCK_MONOTONIC) - started) * 1000.0
  [successful_body(session.response), wall, events]
end

def explain(conn, event)
  binds = Array(event[:binds].respond_to?(:call) ? event[:binds].call : event[:binds])
  conn.exec_query("EXPLAIN (ANALYZE, BUFFERS) #{event[:sql]}", 'EXPLAIN', binds).rows.flatten
end

# Measures every scenario: warm-up, RUNS timed runs, the slowest statement's plan; returns { label => body }.
def measure_phase(conn, ctx, phase, explain_labels)
  session = ActionDispatch::Integration::Session.new(Rails.application)
  scenarios(ctx).to_h do |label, (conversation, params)|
    perform_request(session, ctx, conversation, params)
    runs = Array.new(RUNS) do
      body, wall, events = perform_request(session, ctx, conversation, params)
      { body: body, wall: wall, events: events, presence: PresenceCounter.calls }
    end
    report_scenario(conn, phase, label, runs, explain_labels.include?(label))
    [label, runs.first[:body]]
  end
end

# One line per scenario: median wall time, statements of the median run (executed, served from the query cache), their SQL
# time, OnlineStatusTracker Redis calls, payload size and all wall times.
def scenario_line(phase, label, runs, run)
  executed = run[:events].reject { |event| event[:cached] }
  format('%<phase>-6s %<label>-44s median %<ms>8.1f ms  SQL %<sql>4d (+%<cached>3d cached) %<sqlms>7.1f ms  redis %<redis>3d  ' \
         'payload %<size>3d  (runs %<runs>s)',
         phase: phase, label: label, ms: median(runs.pluck(:wall)), sql: executed.size, cached: run[:events].size - executed.size,
         sqlms: executed.sum { |e| e[:ms] }, redis: run[:presence], size: JSON.parse(run[:body])['payload'].size,
         runs: runs.map { |r| r[:wall].round(1) }.join(', '))
end

def report_scenario(conn, phase, label, runs, with_plan)
  run = runs.min_by { |r| (r[:wall] - median(runs.pluck(:wall))).abs }
  say scenario_line(phase, label, runs, run)
  report_plan(conn, run) if with_plan
end

# The slowest statement of the run and the plan of its page query (the messages SELECT).
def report_plan(conn, run)
  executed = run[:events].reject { |event| event[:cached] }
  slowest = executed.max_by { |event| event[:ms] }
  page_query = executed.find { |event| event[:sql].start_with?('SELECT "messages".*') }
  say "     slowest statement #{slowest[:ms].round(1)} ms: #{slowest[:sql].squish.truncate(160)}"
  say "     page query #{page_query[:ms].round(1)} ms: #{page_query[:sql].squish.truncate(400)}"
  explain(conn, page_query).each { |line| say "       #{line}" }
end

# SQL statements of one request grouped by shape (literals masked).
def report_statements(ctx, label)
  conversation, params = scenarios(ctx).fetch(label)
  _, _, events = perform_request(ActionDispatch::Integration::Session.new(Rails.application), ctx, conversation, params)
  say "Statements of one request '#{label}' (executed / cached):"
  events.group_by { |event| event[:sql].gsub(/'[^']*'|\b\d+\b/, '?').squish.truncate(170) }.each do |shape, list|
    say format('  %<n>3d / %<c>3d  %<shape>s', n: list.count { |e| !e[:cached] }, c: list.count { |e| e[:cached] }, shape: shape)
  end
end

def use_indexes(conn, indexes)
  [HOTFIX_INDEX, NEW_INDEX].each do |name, definition|
    conn.execute(indexes.include?([name, definition]) ? "CREATE INDEX IF NOT EXISTS #{name} ON #{definition}" : "DROP INDEX IF EXISTS #{name}")
  end
  conn.execute('ANALYZE messages')
end

# Serves requests as production does (config.enable_reloading = false): no per-request file-watcher reload check and cached
# template lookup; the test environment otherwise stats the autoload and view paths on every request.
def production_like_runtime!
  Rails.application.reloader.check = -> { false }
  ActionView::Resolver.caching = true
end

# Measures every scenario with the given code and indexes and prints the statements of the open and receipts pages.
def run_phase(conn, ctx, phase, legacy, indexes)
  use_indexes(conn, indexes)
  LegacyCode.enabled = legacy
  say "\n#{phase}: #{legacy ? 'code before this change' : 'current code'}, indexes: #{indexes.map(&:first).join(', ').presence || 'none'}"
  bodies = measure_phase(conn, ctx, phase, scenarios(ctx).keys)
  scenarios(ctx).keys.grep(/open|receipts/).each { |label| report_statements(ctx, label) }
  bodies
ensure
  LegacyCode.enabled = false
end

def run_benchmark(conn, uploaded)
  production_like_runtime!
  ctx = seed(conn, uploaded)
  bodies = PHASES.to_h { |phase, legacy, indexes| [phase, run_phase(conn, ctx, phase, legacy, indexes)] }
  identical = bodies['OLD'].map { |label, body| "#{label}=#{bodies.values.all? { |phase_bodies| phase_bodies[label] == body }}" }
  say "\nBodies byte-identical across #{PHASES.map(&:first).join(', ')}: #{identical.join(', ')}"
end

# Highest id of every table with an integer id column.
def id_watermarks(conn)
  tables = conn.select_values(<<~SQL.squish)
    SELECT table_name FROM information_schema.columns
    WHERE table_schema = 'public' AND column_name = 'id' AND data_type IN ('integer', 'bigint')
  SQL
  tables.index_with { |table| conn.select_value("SELECT COALESCE(MAX(id), 0) FROM #{conn.quote_table_name(table)}").to_i }
end

# Deletes every row created since +watermarks+ (triggers and foreign keys off for the session).
def delete_since(conn, watermarks)
  conn.execute('SET session_replication_role = replica')
  watermarks.each { |table, max_id| conn.execute("DELETE FROM #{conn.quote_table_name(table)} WHERE id > #{max_id}") }
  conn.execute('DELETE FROM cw_event_prune_marks WHERE account_id NOT IN (SELECT id FROM accounts)') if conn.table_exists?('cw_event_prune_marks')
ensure
  conn.execute('SET session_replication_role = DEFAULT')
end

# A committed account with one conversation of LOCK_DEMO_MESSAGES messages, visible to a second connection.
def lock_demo_fixture(uploaded)
  ctx = seed_account(uploaded)
  conversation = with_contacts(ctx, [conversation_row(ctx, NOW - 1.day, NOW)]).first
  conversation = Conversation.find(insert_returning_ids(Conversation, [conversation]).first)
  rows = Array.new(LOCK_DEMO_MESSAGES) { |i| background_message(ctx, { id: conversation.id }, NOW - (LOCK_DEMO_MESSAGES - i).minutes) }
  Message.insert_all(rows) # rubocop:disable Rails/SkipsModelValidations
  ctx.merge(target: conversation)
end

# Wall ms of the latest-page request while another connection holds the conversation row lock for LOCK_HOLD seconds, as a
# concurrent locked request (update_last_seen, attachments, message create, another index) or a message insert does.
def request_behind_lock(session, ctx)
  locked = Queue.new
  holder = Thread.new do
    ActiveRecord::Base.connection_pool.with_connection do
      Conversation.transaction do
        Conversation.lock.find(ctx[:target].id)
        locked << true
        sleep LOCK_HOLD
      end
    end
  end
  locked.pop
  wall = perform_request(session, ctx, ctx[:target], {})[1]
  holder.join
  wall
end

def lock_wait_demo(conn, uploaded)
  watermarks = id_watermarks(conn)
  ctx = lock_demo_fixture(uploaded)
  session = ActionDispatch::Integration::Session.new(Rails.application)
  say "\nRow-lock coupling (committed #{LOCK_DEMO_MESSAGES}-message conversation; a second connection holds its row lock " \
      "#{(LOCK_HOLD * 1000).round} ms):"
  [[true, 'OLD'], [false, 'NEW']].each do |legacy, phase|
    LegacyCode.enabled = legacy
    perform_request(session, ctx, ctx[:target], {})
    free = Array.new(RUNS) { perform_request(session, ctx, ctx[:target], {})[1] }
    blocked = Array.new(RUNS) { request_behind_lock(session, ctx) }
    say format('%<phase>-6s latest page: median %<free>7.1f ms without a concurrent lock holder, %<blocked>7.1f ms behind one',
               phase: phase, free: median(free), blocked: median(blocked))
  end
ensure
  LegacyCode.enabled = false
  delete_since(conn, watermarks) if watermarks
end

conn = ActiveRecord::Base.connection
uploaded = []
begin
  conn.transaction do
    run_benchmark(conn, uploaded)
    raise ActiveRecord::Rollback
  end
  lock_wait_demo(conn, uploaded)
ensure
  uploaded.each { |key| ActiveStorage::Blob.service.delete(key) }
end
