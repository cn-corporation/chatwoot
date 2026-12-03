# Measures opening a dialogue in the dashboard: the requests it fires at once for one conversation (show, the messages page before
# the newest message, attachments, labels, update_last_seen, linked source channels, participants), at production volume, through
# the full Rack stack (ActionDispatch::Integration::Session, api_access_token auth).
#
# Usage: FRONTEND_URL=http://localhost:3000 POSTGRES_DATABASE=chatwoot_perfopen REDIS_URL=redis://localhost:6379/15 \
#          RAILS_ENV=development bundle exec rails runner script/benchmarks/dialogue_open.rb
#
# FRONTEND_URL is the host of the attachment and avatar URLs. Requests are served with production-like runtime settings (code eager
# loaded, no per-request reload check, cached template lookup, Bullet off, info logging). The data is committed, because the
# parallel phase reads it from other connections, and deleted afterwards (every row above the per-table id watermark taken before,
# and the blob files written to the disk service). One account gets BACKGROUND_CONVERSATIONS conversations of BACKGROUND_MESSAGES
# messages each and the TARGET conversation of HEAVY_MESSAGES messages, all bulk-inserted in created_at order so the TARGET's rows
# are spread over the heap; the TARGET mixes incoming (contact), outgoing (three agents, an agent bot), private and activity
# messages, ATTACHED_MESSAGES of them carry an image or a PDF (some two images) whose blob file exists, and the contact, the agents
# and the bot have avatars. BACKGROUND_ATTACHMENT_SHARE of the other messages get an attachment row without a file, so the
# attachments table is large next to the TARGET's attachments as in production. The TARGET is assigned to the requesting
# administrator, has labels and participants; its inbox is an API inbox, so linked_source_channels has nothing to look up.
#
# Two phases run on the same data: OLD (the code before this change: every conversation request but the messages index holds the
# conversation row lock for its whole duration, the attachments action and view as they were, update_last_seen's two update_column)
# and NEW (current code).
# 1. Alone: every request once to warm up and then RUNS times; the median wall time, its SQL statements (executed / served from the
#    query cache) and SQL time, and the OnlineStatusTracker Redis calls are printed, the statements of update_last_seen and
#    attachments grouped by shape, and the attachments page and count queries with EXPLAIN (ANALYZE, BUFFERS). The GET response
#    bodies of the two phases are compared byte for byte (update_last_seen runs last and the last seen times are reset before each
#    phase, so show and the messages page read the same ones).
# 2. Parallel open: all requests start at the same instant against the conversation, ROUNDS times, first from threads of this
#    process (one GVL, like one Puma worker), then from forked processes (one per request, like requests spread over Puma workers;
#    each process sends its request once to warm up before the common start). Each request's wall time is measured from the common
#    start; the median per request and of the slowest request are printed.
require 'zlib'
require 'tmpdir'

abort('Run with RAILS_ENV=development') unless Rails.env.development?
abort('Set FRONTEND_URL, the host of attachment and avatar URLs') if ENV['FRONTEND_URL'].blank?
$stdout.sync = true

BACKGROUND_CONVERSATIONS = 2_500
BACKGROUND_MESSAGES = 20..60
HEAVY_MESSAGES = 10_000
TARGET_SPAN = [365.days, 2.minutes].freeze
HEAVY_TYPE_SHARES = [[0.45, :incoming], [0.80, :outgoing], [0.85, :bot], [0.92, :private], [1.0, :activity]].freeze
ATTACHED_MESSAGES = 270
PAIR_SHARE = 0.12
PDF_SHARE = 0.3
BACKGROUND_ATTACHMENT_SHARE = 0.5
BATCH_SIZE = 10_000
POOL_SIZE = 16
RUNS = 7
ROUNDS = 7
START_DELAY = 0.2
RNG = Random.new(11)
NOW = Time.current
LEGACY_VIEWS = Dir.mktmpdir('dialogue_open_legacy_views')
LEGACY_ATTACHMENTS_VIEW = <<~JBUILDER.freeze
  json.meta do
    json.total_count @attachments_count
  end

  json.payload @attachments do |attachment|
    json.message_id attachment.push_event_data[:message_id]
    json.thumb_url attachment.push_event_data[:thumb_url]
    json.data_url attachment.push_event_data[:data_url]
    json.file_size attachment.push_event_data[:file_size]
    json.file_type attachment.push_event_data[:file_type]
    json.extension attachment.push_event_data[:extension]
    json.width attachment.push_event_data[:width]
    json.height attachment.push_event_data[:height]
    json.created_at attachment.message.created_at.to_i
    json.sender attachment.message.sender.push_event_data if attachment.message.sender
  end
JBUILDER

# Restores the code before this change while +enabled+.
module LegacyCode
  mattr_accessor :enabled, default: false

  # Every request on a conversation held its row lock, except the messages index.
  module Lock
    private

    def lock_support_workflow?
      return super unless LegacyCode.enabled

      !(is_a?(Api::V1::Accounts::Conversations::MessagesController) && action_name == 'index')
    end
  end

  # ConversationsController#attachments and its view, and the last seen update with one statement per column, before this change.
  module Conversations
    def attachments
      return super unless LegacyCode.enabled

      @attachments_count = @conversation.attachments.count
      @attachments = @conversation.attachments.includes(:message).order(created_at: :desc).page(attachment_params[:page]).per(100)
      render 'dialogue_open_legacy/attachments', formats: [:json]
    end

    private

    def update_last_seen_on_conversation(last_seen_at, update_assignee)
      return super unless LegacyCode.enabled

      @conversation.update_column(:agent_last_seen_at, last_seen_at) # rubocop:disable Rails/SkipsModelValidations
      @conversation.update_column(:assignee_last_seen_at, last_seen_at) if update_assignee.present? # rubocop:disable Rails/SkipsModelValidations
    end
  end
end
FileUtils.mkdir_p(File.join(LEGACY_VIEWS, 'dialogue_open_legacy'))
File.write(File.join(LEGACY_VIEWS, 'dialogue_open_legacy', 'attachments.json.jbuilder'), LEGACY_ATTACHMENTS_VIEW)
Api::V1::Accounts::ConversationsController.prepend_view_path(LEGACY_VIEWS)
Api::V1::Accounts::ConversationsController.prepend(LegacyCode::Lock, LegacyCode::Conversations)
Api::V1::Accounts::Conversations::BaseController.prepend(LegacyCode::Lock)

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

def say(line = '')
  puts line
end

def median(values)
  values.sort[values.size / 2]
end

def monotonic_ms
  Process.clock_gettime(Process::CLOCK_MONOTONIC) * 1000.0
end

def random_time_between(from, to)
  from + (RNG.rand * (to - from))
end

# Serves requests as production does: code eager loaded, no per-request reload check, cached template lookup, no Bullet, info
# logging, and a connection pool large enough for the parallel phase.
def production_like_runtime!
  Rails.application.eager_load!
  Rails.application.reloader.check = -> { false }
  ActionView::Resolver.caching = true
  Bullet.enable = false if defined?(Bullet)
  Rails.logger.level = :info
  ActiveRecord::Base.establish_connection(ActiveRecord::Base.connection_db_config.configuration_hash.merge(pool: POOL_SIZE))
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
  upload_blob(PNG_BYTES, "photo-#{RNG.rand(10**6)}.png", 'image/png', { identified: true, width: 64, height: 48, analyzed: true }, uploaded)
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

# Creates the account, the API inbox, three agents (the first an administrator who makes the requests) and an agent bot, all with
# avatars.
def seed_account(uploaded)
  account = Account.create!(name: "bench-dialogue-#{SecureRandom.hex(4)}")
  agents = [create_agent(account, 'bench admin', :administrator), create_agent(account, 'bench agent 2', :agent),
            create_agent(account, 'bench agent 3', :agent)]
  inbox = Inbox.create!(account: account, channel: Channel::Api.create!(account: account), name: 'bench inbox')
  agents.each { |agent| InboxMember.create!(user: agent, inbox: inbox) }
  bot = AgentBot.create!(name: 'bench bot', account: account)
  attach_blobs('User', 'avatar', agents.map(&:id), Array.new(agents.size) { image_blob(uploaded) })
  attach_blobs('AgentBot', 'avatar', [bot.id], [image_blob(uploaded)])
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

# [first message time, last message time, message count] of the TARGET and the background conversations.
def conversation_specs
  target = [NOW - TARGET_SPAN.first, NOW - TARGET_SPAN.last, HEAVY_MESSAGES]
  [target] + Array.new(BACKGROUND_CONVERSATIONS) do
    from = random_time_between(NOW - 365.days, NOW - 1.hour)
    [from, [from + (RNG.rand * 30.days), NOW].min, RNG.rand(BACKGROUND_MESSAGES)]
  end
end

# Inserts the conversations of conversation_specs; returns [{ id:, contact_id:, from:, to:, count: }] with the TARGET first.
def seed_conversations(ctx)
  specs = conversation_specs
  rows = with_contacts(ctx, specs.map { |from, to, _| conversation_row(ctx, from, to) })
  insert_returning_ids(Conversation, rows).each_with_index.map do |id, i|
    { id: id, contact_id: rows[i][:contact_id], from: specs[i][0], to: specs[i][1], count: specs[i][2] }
  end
end

# Message times spread over each conversation's lifetime, their conversation index and the chronological order.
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
    message_type: RNG.rand(2), content_type: 0, private: false, status: 0, sender_type: nil, sender_id: nil, created_at: at, updated_at: at }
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
    sender_type: sender_type, sender_id: sender_id, created_at: at, updated_at: at }
end

# Inserts all messages in created_at order and returns the TARGET's message ids in created_at order.
def seed_messages(ctx, conversations)
  times, owners, order = message_schedule(conversations)
  target_ids = []
  order.each_slice(BATCH_SIZE) do |batch|
    rows = batch.map do |i|
      at = Time.zone.at(times[i])
      owners[i].zero? ? heavy_message(ctx, conversations.first, at) : background_message(ctx, conversations[owners[i]], at)
    end
    Message.insert_all(rows, returning: %w[id conversation_id]).rows.each do |id, conversation_id| # rubocop:disable Rails/SkipsModelValidations
      target_ids << id if conversation_id == conversations.first[:id]
    end
  end
  target_ids
end

# Gives ATTACHED_MESSAGES of the TARGET's non-activity messages an image or a PDF (PAIR_SHARE of the images come in pairs); every
# attachment gets its own created_at, after its message's.
def seed_attachments(ctx, message_ids, uploaded)
  candidates = Message.unscoped.where(id: message_ids).where.not(message_type: 2).pluck(:id, :created_at)
  attachment_rows = []
  blob_rows = []
  candidates.sample(ATTACHED_MESSAGES, random: RNG).each do |message_id, created_at|
    pdf = RNG.rand < PDF_SHARE
    (pdf || RNG.rand > PAIR_SHARE ? 1 : 2).times do |index|
      at = created_at + index.seconds
      attachment_rows << { message_id: message_id, account_id: ctx[:account].id, file_type: pdf ? 3 : 0, extension: pdf ? 'pdf' : 'png',
                           created_at: at, updated_at: at }
      blob_rows << (pdf ? pdf_blob(uploaded) : image_blob(uploaded))
    end
  end
  attach_blobs('Attachment', 'file', insert_returning_ids(Attachment, attachment_rows), blob_rows)
  attachment_rows.size
end

# Gives BACKGROUND_ATTACHMENT_SHARE of the other conversations' messages an attachment row without a file (never rendered), so the
# attachments table is not tiny next to messages, as in production, and the planner reads it through its message_id index.
def seed_background_attachments(ctx, target_id)
  messages = Message.unscoped.where(account_id: ctx[:account].id).where.not(conversation_id: target_id).pluck(:id, :created_at)
  rows = messages.select { RNG.rand < BACKGROUND_ATTACHMENT_SHARE }.map do |message_id, at|
    { message_id: message_id, account_id: ctx[:account].id, file_type: 0, extension: 'png', created_at: at, updated_at: at }
  end
  insert_returning_ids(Attachment, rows).size
end

# Labels and two participants on the TARGET, written through the models.
def decorate_target(ctx, target)
  target.update_labels(%w[vip billing follow-up])
  ctx[:agents].drop(1).each { |agent| ConversationParticipant.create!(conversation: target, user: agent) }
end

def postgres_version
  ActiveRecord::Base.connection.select_value('SHOW server_version')
end

def seed(uploaded)
  ctx = seed_account(uploaded)
  conversations = seed_conversations(ctx)
  target_id = conversations.first[:id]
  attach_blobs('Contact', 'avatar', [conversations.first[:contact_id]], [image_blob(uploaded)])
  target_ids = seed_messages(ctx, conversations)
  attachments = [seed_attachments(ctx, target_ids, uploaded), seed_background_attachments(ctx, target_id)]
  target = Conversation.find(target_id)
  decorate_target(ctx, target)
  ActiveRecord::Base.connection.execute('VACUUM ANALYZE')
  report_seed(ctx, conversations.size, target_ids.size, attachments)
  ctx.merge(target: target, newest_id: target_ids.last)
end

def report_seed(ctx, conversations, target_messages, attachments)
  say "Seeded: #{conversations} conversations, #{Message.where(account_id: ctx[:account].id).count} messages (TARGET " \
      "#{target_messages}), #{attachments.first} TARGET attachments and #{attachments.last} other ones, Postgres #{postgres_version}"
end

# The dashboard's requests when the TARGET is opened: label => [verb, path, params]. update_last_seen comes last, so the requests
# measured alone before it read the last seen times the phase started with.
def dialogue_requests(ctx)
  base = "/api/v1/accounts/#{ctx[:account].id}/conversations/#{ctx[:target].display_id}"
  {
    'show' => [:get, base, {}],
    'messages (before=newest)' => [:get, "#{base}/messages", { before: ctx[:newest_id] }],
    'attachments' => [:get, "#{base}/attachments", {}],
    'labels' => [:get, "#{base}/labels", {}],
    'linked_source_channels' => [:get, "#{base}/linked_source_channels", {}],
    'participants' => [:get, "#{base}/participants", {}],
    'update_last_seen' => [:post, "#{base}/update_last_seen", {}]
  }
end

# A sql.active_record subscriber appending every statement to +events+.
def sql_collector(events)
  lambda do |_name, started, finished, _id, payload|
    next if %w[SCHEMA TRANSACTION].include?(payload[:name])

    events << { ms: (finished - started) * 1000.0, sql: payload[:sql], binds: payload[:type_casted_binds], cached: payload[:cached] }
  end
end

def successful_body(session)
  abort("HTTP #{session.response.status}: #{session.response.body.truncate(300)}") unless session.response.status == 200
  session.response.body
end

def send_request(session, ctx, request)
  verb, path, params = request
  session.public_send(verb, path, params: params, headers: { 'api_access_token' => ctx[:agents].first.access_token.token })
  successful_body(session)
end

# Performs one request with an empty query cache and returns [body, wall ms, events, presence calls].
def perform_request(session, ctx, request)
  events = []
  ActiveRecord::Base.connection.clear_query_cache
  PresenceCounter.calls = 0
  started = monotonic_ms
  body = ActiveSupport::Notifications.subscribed(sql_collector(events), 'sql.active_record') { send_request(session, ctx, request) }
  [body, monotonic_ms - started, events, PresenceCounter.calls]
end

def request_line(phase, label, runs)
  walls = runs.pluck(1)
  run = runs.min_by { |r| (r[1] - median(walls)).abs }
  executed = run[2].reject { |event| event[:cached] }
  format('%<phase>-4s %<label>-26s median %<ms>7.1f ms  SQL %<sql>4d (+%<cached>3d cached) %<sqlms>6.1f ms  redis %<redis>3d  (runs %<runs>s)',
         phase: phase, label: label, ms: median(walls), sql: executed.size, cached: run[2].size - executed.size,
         sqlms: executed.sum { |e| e[:ms] }, redis: run[3], runs: walls.map { |w| w.round(1) }.join(', '))
end

# Times every request alone; returns { label => [body, events of the median run] }.
def measure_alone(ctx, phase)
  session = ActionDispatch::Integration::Session.new(Rails.application)
  dialogue_requests(ctx).to_h do |label, request|
    perform_request(session, ctx, request)
    runs = Array.new(RUNS) { perform_request(session, ctx, request) }
    say request_line(phase, label, runs)
    [label, [runs.first[0], runs.min_by { |r| (r[1] - median(runs.map { |x| x[1] })).abs }[2]]]
  end
end

def report_statements(phase, label, events)
  say "#{phase} statements of #{label} (executed / cached):"
  events.group_by { |event| event[:sql].gsub(/'[^']*'|\b\d+\b/, '?').squish.truncate(150) }.each do |shape, list|
    say format('  %<n>3d / %<c>3d  %<shape>s', n: list.count { |e| !e[:cached] }, c: list.count { |e| e[:cached] }, shape: shape)
  end
end

def explain(event)
  binds = Array(event[:binds].respond_to?(:call) ? event[:binds].call : event[:binds])
  ActiveRecord::Base.connection.exec_query("EXPLAIN (ANALYZE, BUFFERS) #{event[:sql]}", 'EXPLAIN', binds).rows.flatten
end

# The attachments page query and count query of a request with their plans.
def report_attachment_queries(phase, events)
  queries = events.reject { |event| event[:cached] }
  queries.select { |event| event[:sql].match?(/\ASELECT (COUNT\(\*\)|"attachments"\.\*) FROM "attachments"/) }.each do |event|
    say "#{phase} #{event[:ms].round(1)} ms: #{event[:sql].squish.truncate(300)}"
    explain(event).each { |line| say "       #{line}" }
  end
end

def run_alone_phase(ctx, phase, legacy)
  LegacyCode.enabled = legacy
  ctx[:target].update_columns(agent_last_seen_at: NOW - 1.day, assignee_last_seen_at: NOW - 1.day) # rubocop:disable Rails/SkipsModelValidations
  say "\n#{phase}: #{legacy ? 'code before this change' : 'current code'}, each request alone"
  results = measure_alone(ctx, phase)
  report_statements(phase, 'update_last_seen', results['update_last_seen'][1])
  report_statements(phase, 'attachments', results['attachments'][1])
  report_attachment_queries(phase, results['attachments'][1])
  results.transform_values(&:first)
ensure
  LegacyCode.enabled = false
end

# Fires every dialogue request at once from its own thread; returns { label => wall ms from the common start }.
def parallel_round_threads(ctx, sessions)
  start = Queue.new
  started_at = nil
  threads = dialogue_requests(ctx).map do |label, request|
    Thread.new do
      ActiveRecord::Base.connection_pool.with_connection do
        start.pop
        send_request(sessions[label], ctx, request)
        [label, monotonic_ms - started_at]
      end
    end
  end
  sleep 0.2
  started_at = monotonic_ms
  threads.size.times { start << true }
  threads.to_h(&:value)
end

def signal(pipe, line)
  pipe.puts(line)
  pipe.flush
end

# Runs +request+ in a forked process: once to warm the process up (its own database and Redis connections, prepared statements),
# then, after signalling +pipes+[:ready], at the wall clock start time the parent writes to the returned pipe; signals [label, ms
# since the start] to +pipes+[:results]. The process leaves with exit! whatever happens, so it never runs this script's cleanup.
def forked_request(ctx, label, request, pipes)
  go, go_writer = IO.pipe
  fork do
    session = ActionDispatch::Integration::Session.new(Rails.application)
    send_request(session, ctx, request)
    signal(pipes[:ready], label)
    start_at = go.gets.to_f
    sleep([start_at - Time.now.to_f, 0].max)
    send_request(session, ctx, request)
    signal(pipes[:results], [label, (Time.now.to_f - start_at) * 1000.0].to_json)
  ensure
    exit!(0)
  end
  go.close
  go_writer
end

# Fires every dialogue request at once from its own forked process, once all of them are warm; returns { label => wall ms from the
# common start }.
def parallel_round_processes(ctx)
  ready, ready_writer = IO.pipe
  results, results_writer = IO.pipe
  pipes = { ready: ready_writer, results: results_writer }
  starts = dialogue_requests(ctx).map { |label, request| forked_request(ctx, label, request, pipes) }
  pipes.each_value(&:close)
  starts.size.times { ready.gets }
  start_at = Time.now.to_f + START_DELAY
  starts.each { |go| signal(go, start_at) }
  Process.waitall
  results.read.lines.to_h { |line| JSON.parse(line) }
ensure
  [ready, results, *starts].each { |io| io&.close }
end

def report_parallel(phase, mode, rounds)
  slowest = rounds.map { |round| round.max_by(&:last) }
  say "#{phase} parallel open (#{mode}): slowest request median #{median(slowest.map(&:last)).round(1)} ms, " \
      "slowest was #{tally_line(slowest.map(&:first))}"
  rounds.first.each_key { |label| say parallel_line(label, rounds.map { |round| round.fetch(label) }) }
end

def tally_line(labels)
  labels.tally.map { |label, count| "#{label} x#{count}" }.join(', ')
end

def parallel_line(label, walls)
  format('       %<label>-26s median %<ms>7.1f ms  (rounds %<runs>s)', label: label, ms: median(walls), runs: walls.map(&:round).join(', '))
end

def run_parallel_phase(ctx, phase, legacy)
  LegacyCode.enabled = legacy
  sessions = dialogue_requests(ctx).keys.index_with { ActionDispatch::Integration::Session.new(Rails.application) }
  parallel_round_threads(ctx, sessions)
  report_parallel(phase, 'threads of one process', Array.new(ROUNDS) { parallel_round_threads(ctx, sessions) })
  report_parallel(phase, 'one process per request', Array.new(ROUNDS) { parallel_round_processes(ctx) })
ensure
  LegacyCode.enabled = false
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
ensure
  conn.execute('SET session_replication_role = DEFAULT')
end

def run_benchmark(uploaded)
  ctx = seed(uploaded)
  bodies = [['OLD', true], ['NEW', false]].to_h { |phase, legacy| [phase, run_alone_phase(ctx, phase, legacy)] }
  gets = dialogue_requests(ctx).select { |_, request| request.first == :get }.keys
  say "\nGET bodies byte-identical OLD vs NEW: #{gets.map { |label| "#{label}=#{bodies['OLD'][label] == bodies['NEW'][label]}" }.join(', ')}"
  say
  [['OLD', true], ['NEW', false]].each { |phase, legacy| run_parallel_phase(ctx, phase, legacy) }
end

production_like_runtime!
conn = ActiveRecord::Base.connection
uploaded = []
watermarks = id_watermarks(conn)
begin
  run_benchmark(uploaded)
ensure
  delete_since(ActiveRecord::Base.connection, watermarks)
  uploaded.each { |key| ActiveStorage::Blob.service.delete(key) }
  FileUtils.rm_rf(LEGACY_VIEWS)
end
