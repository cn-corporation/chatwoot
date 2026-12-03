# Measures the conversation list (GET /api/v1/accounts/:account_id/conversations, Api::V1::Accounts::ConversationsController#index)
# through the full Rack stack (ActionDispatch::Integration::Session, api_access_token auth): the Archive tab (status=resolved,
# assignee_type=resolved, sort_by=priority_desc) pages 1 and 2, as the dashboard requests them, and an Open tab page, along
# with the filter (POST .../conversations/filter, status resolved) pages 1 and 2 and the rows of Archive page 1
# (GET .../conversations/rows).
#
# Usage: RAILS_ENV=development POSTGRES_DATABASE=chatwoot_perflist REDIS_URL=redis://localhost:6379/13 FRONTEND_URL=http://localhost:3000 \
#          DISABLE_MINI_PROFILER=1 bundle exec rails runner script/benchmarks/list_rows.rb
#
# The first run seeds the account BENCH_ACCOUNT into the development database and commits it; later runs reuse it (drop the
# database to seed again). The account has CONVERSATIONS conversations over TELEGRAM_INBOXES Telegram inboxes, an API inbox with
# a reply window and a website inbox, RESOLVED of them resolved. Every conversation has its own contact (most with an avatar)
# and MESSAGES_PER_CONVERSATION messages written in created_at order: incoming from the contact, outgoing from agents (most with
# an avatar) and an agent bot, private notes and activity messages, content_attributes written through the model's JSON store
# coder (JSON strings, as in production). Resolved conversations mostly end with the "marked resolved" activity message; the last
# messages often carry an image or a file. Older resolved conversations keep their assignee and team, open ones have both; a
# share of conversations was never seen by an agent (agent_last_seen_at NULL), so all their incoming messages are unread.
# HEAVY_MESSAGES conversations of 10 k+ messages sit on each measured Archive page. Agents and contacts are partly online
# (OnlineStatusTracker presence in Redis). Only to speed up seeding, the messages content trigram index is dropped while the
# messages are inserted and built again afterwards.
#
# Two phases run on the same data: BEFORE, the code in production (commit af76e0302c: the list partial and the views it renders
# frozen under LEGACY_VIEWS, every row queried on its own, no Conversations::ListRowPreloader, the filter preloading every
# message of the listed conversations; the rows endpoint renders that partial too), and AFTER, the current code. Requests are
# served with production-like runtime settings (see production_like_runtime!). Every request runs once to warm up and then RUNS
# times with an empty query cache; for the run of median server time (the controller action, as "Completed in" logs it) it
# prints the full Rack wall time, the Ruby process CPU time, the SQL statements and their time, the allocated objects, the
# OnlineStatusTracker Redis reads and the split of the server time into the finder's tab counts, the rest of the action (page
# query, preloads, Conversations::ListRowPreloader) and the rendering, each with its SQL time. The bodies of the two phases are
# compared byte for byte, the statements of one Archive page 1 request are listed per shape, and EXPLAIN (ANALYZE, BUFFERS)
# shows the batched per-conversation queries of that page and, for contrast, the per-row unread count of its largest never-seen
# conversation.
require 'securerandom'

abort('Run with RAILS_ENV=development') unless Rails.env.development?
abort('Set FRONTEND_URL (the URL host the list renders avatar and attachment links with)') if ENV['FRONTEND_URL'].blank?
abort('Unset CONVERSATION_RESULTS_PER_PAGE so the finder uses its default page size') if ENV['CONVERSATION_RESULTS_PER_PAGE']
abort('Set DISABLE_MINI_PROFILER=1 (rack-mini-profiler would instrument every request)') if defined?(Rack::MiniProfiler)
$stdout.sync = true

BENCH_ACCOUNT = 'bench-list-rows'.freeze
CONVERSATIONS = 12_000
RESOLVED = 10_000
UNRESOLVED = { 'open' => 1_200, 'pending' => 400, 'stand_by' => 250, 'snoozed' => 150 }.freeze
TELEGRAM_INBOXES = 3
INBOX_SHARES = [[0.6, 0], [0.75, 1], [0.85, 2], [0.95, 3], [1.0, 4]].freeze
AGENTS = 8
TEAMS = 3
LABELS = %w[vip deposit withdrawal bonus verification complaint kyc].freeze
TOPICS = %w[deposits_withdrawals bonus verification].freeze
OTHER_EVENTS = %w[first_response reply_time conversation_opened].freeze
MESSAGES_PER_CONVERSATION = 60..200
HEAVY_MESSAGES = [24_000, 16_000, 11_000].freeze
PHRASES = ['Здравствуйте, не пришёл депозит', 'Hello, my withdrawal is still pending, please check', 'Отправил чек, проверьте пожалуйста',
           'We have credited your account, please check the balance', 'Какой минимальный вывод?', 'Please send a screenshot of the payment',
           'Спасибо, всё получил', 'Your verification is complete', 'Бонус не начислился после пополнения', 'Thank you for waiting'].freeze
TYPE_SHARES = [[0.45, :incoming], [0.72, :outgoing], [0.82, :bot], [0.85, :private], [1.0, :activity]].freeze
ATTACHMENT_SHARE = 0.2
AVATAR_SHARE = 0.7
NEVER_SEEN_SHARE = 0.35
OLD_ASSIGNED_SHARE = 0.35
REPORTING_EVENTS_PER_CONVERSATION = 1..4
ONLINE_SHARE = 0.2
BATCH_SIZE = 10_000
RUNS = 7
RNG = Random.new(20_261_203)
NOW = Time.current.change(usec: 0)
ARCHIVE = { status: 'resolved', assignee_type: 'resolved', sort_by: 'priority_desc' }.freeze
OPEN_TAB = { status: 'open', assignee_type: 'all', sort_by: 'last_activity_at_desc' }.freeze
LEGACY_VIEWS = Rails.root.join('spec/fixtures/files/conversation_list_af76e0302c').to_s
Rails.logger.level = :info

def say(line = '')
  puts line
end

def median(values)
  sorted = values.sort
  sorted[sorted.size / 2]
end

def random_time_between(from, to)
  from + (RNG.rand * (to - from))
end

def pick_share(shares)
  roll = RNG.rand
  shares.find { |limit, _| roll < limit }.last
end

# Inserts the rows in batches and returns the ids in row order.
def insert_returning_ids(model, rows)
  rows.each_slice(BATCH_SIZE).flat_map { |batch| model.insert_all(batch, returning: %w[id]).rows.flatten } # rubocop:disable Rails/SkipsModelValidations
end

def blob_row(filename, content_type, metadata)
  { key: SecureRandom.base36(28), filename: filename, content_type: content_type, metadata: metadata, byte_size: RNG.rand(20_000..900_000),
    checksum: SecureRandom.base64(16), service_name: 'local', created_at: NOW }
end

def image_blob_row(name)
  blob_row("#{name}.jpg", 'image/jpeg', { identified: true, width: RNG.rand(200..1600), height: RNG.rand(200..1600), analyzed: true })
end

# Attaches one inserted blob per record as +name+ (active_storage_attachments rows) and returns the blob ids.
def attach_blobs(record_type, name, record_ids, blob_rows)
  blob_ids = insert_returning_ids(ActiveStorage::Blob, blob_rows)
  rows = record_ids.zip(blob_ids).map { |id, blob_id| { name: name, record_type: record_type, record_id: id, blob_id: blob_id, created_at: NOW } }
  ActiveStorage::Attachment.insert_all(rows) if rows.any? # rubocop:disable Rails/SkipsModelValidations
  blob_ids
end

def create_user(account, name, role)
  user = User.new(name: name, display_name: "#{name} (support)", email: "#{name.parameterize}-#{SecureRandom.hex(4)}@bench.test",
                  password: 'Password1!', custom_attributes: { 'shift' => %w[day night].sample(random: RNG) })
  user.skip_confirmation!
  user.save!
  AccountUser.create!(account: account, user: user, role: role, auto_offline: RNG.rand < 0.5, availability: RNG.rand(0..2))
  user
end

def seed_people(account)
  admin = create_user(account, 'bench admin', :administrator)
  agents = Array.new(AGENTS) { |i| create_user(account, "bench agent #{i}", :agent) }
  with_avatar = agents.select { RNG.rand < AVATAR_SHARE }
  attach_blobs('User', 'avatar', with_avatar.map(&:id), with_avatar.map { |agent| image_blob_row("agent-#{agent.id}") })
  bot = AgentBot.create!(account: account, name: 'bench bot', description: 'flows', outgoing_url: 'http://localhost:9/bot')
  teams = Array.new(TEAMS) { |i| Team.create!(account: account, name: "bench team #{i}", description: 'line') }
  ([admin] + agents).each_with_index { |user, i| TeamMember.create!(team: teams[i % TEAMS], user: user) }
  LABELS.each { |title| Label.create!(account: account, title: title, show_on_sidebar: true) }
  { admin: admin, agents: agents, bot: bot, teams: teams }
end

def seed_inboxes(account, admin)
  telegram_ids = insert_returning_ids(Channel::Telegram, Array.new(TELEGRAM_INBOXES) do |i|
    { account_id: account.id, bot_name: "bench_bot_#{i}", bot_token: "#{SecureRandom.hex(5)}:bench", created_at: NOW, updated_at: NOW }
  end)
  channels = telegram_ids.map { |id| Channel::Telegram.find(id) }
  channels << Channel::Api.create!(account: account, additional_attributes: { 'agent_reply_time_window' => '24' })
  channels << Channel::WebWidget.create!(account: account, website_url: 'https://bench.test')
  channels.each_with_index.map do |channel, i|
    inbox = Inbox.create!(account: account, channel: channel, name: "bench inbox #{i}")
    InboxMember.create!(user: admin, inbox: inbox)
    inbox
  end
end

def contact_row(account, created_at)
  { account_id: account.id, name: "Player #{RNG.rand(1_000_000)}", phone_number: "+7700#{RNG.rand(1_000_000..9_999_999)}",
    email: (RNG.rand < 0.3 ? "player#{RNG.rand(10_000_000)}@mail.test" : nil), identifier: SecureRandom.hex(6),
    additional_attributes: { 'username' => "player_#{RNG.rand(1_000_000)}", 'language_code' => 'ru', 'social_telegram_user_id' => RNG.rand(10**9) },
    custom_attributes: { 'player_id' => RNG.rand(10**7).to_s, 'club' => %w[666666 479809 601798].sample(random: RNG) },
    blocked: false, blocked_until: (RNG.rand < 0.03 ? NOW + 2.days : nil), created_at: created_at, updated_at: created_at }
end

def status_list
  statuses = Array.new(RESOLVED, 'resolved')
  UNRESOLVED.each { |status, count| statuses.concat(Array.new(count, status)) }
  statuses.concat(Array.new(CONVERSATIONS - statuses.size, 'open')).shuffle(random: RNG)
end

def assignment_attributes(status, people)
  return { assignee_id: nil, team_id: nil } unless status != 'resolved' || RNG.rand < OLD_ASSIGNED_SHARE

  { assignee_id: (people[:agents].sample(random: RNG).id if RNG.rand < 0.85), team_id: people[:teams].sample(random: RNG).id }
end

def resolution_attributes(status)
  custom_attributes = { 'topic' => TOPICS.sample(random: RNG) }
  return { resolution_reason: nil, custom_attributes: custom_attributes } unless status == 'resolved'

  resolved = { 'resolved_at' => NOW.iso8601, 'close_topics' => %w[deposit bonus], 'custom_resolution_reason' => 'answered' }
  { resolution_reason: RNG.rand(0..5), custom_attributes: custom_attributes.merge(resolved) }
end

def conversation_attributes(status, people)
  { priority: (RNG.rand(0..3) if RNG.rand < 0.4), cached_label_list: (LABELS.sample(RNG.rand(1..3), random: RNG).join(',') if RNG.rand < 0.4),
    additional_attributes: { 'chat_id' => RNG.rand(10**9), 'conversation_language' => 'ru' } }
    .merge(assignment_attributes(status, people), resolution_attributes(status))
end

def conversation_row(account, inbox, status, people)
  created_at = random_time_between(NOW - 300.days, NOW - 2.hours)
  updated_at = [created_at + (RNG.rand * 20.days), NOW - 1.minute].min
  seen = RNG.rand < NEVER_SEEN_SHARE ? nil : updated_at - (RNG.rand * 3.days)
  { account_id: account.id, inbox_id: inbox.id, status: Conversation.statuses[status], created_at: created_at, updated_at: updated_at,
    last_activity_at: updated_at, agent_last_seen_at: seen, assignee_last_seen_at: seen, contact_last_seen_at: updated_at,
    first_reply_created_at: created_at + 3.minutes, waiting_since: (status == 'open' ? updated_at : nil) }
    .merge(conversation_attributes(status, people))
end

# Inserts one contact (most with an avatar) and its contact inbox per conversation row; returns the rows with contact_id and
# contact_inbox_id.
def with_contacts(account, rows)
  contact_ids = insert_returning_ids(Contact, rows.map { |row| contact_row(account, row[:created_at]) })
  avatar_ids = contact_ids.select { RNG.rand < AVATAR_SHARE }
  attach_blobs('Contact', 'avatar', avatar_ids, avatar_ids.map { |id| image_blob_row("contact-#{id}") })
  contact_inbox_ids = insert_returning_ids(ContactInbox, rows.zip(contact_ids).map do |row, contact_id|
    { contact_id: contact_id, inbox_id: row[:inbox_id], source_id: RNG.rand(10**9).to_s, created_at: row[:created_at], updated_at: row[:created_at] }
  end)
  rows.each_with_index.map { |row, i| row.merge(contact_id: contact_ids[i], contact_inbox_id: contact_inbox_ids[i]) }
end

# Inserts the conversations with their contacts; returns [{ id:, inbox_id:, contact_id:, status:, created_at:, updated_at: }].
def seed_conversations(account, inboxes, people)
  rows = with_contacts(account, status_list.map { |status| conversation_row(account, inboxes[pick_share(INBOX_SHARES)], status, people) })
  insert_returning_ids(Conversation, rows).zip(rows).map do |id, row|
    row.slice(:inbox_id, :contact_id, :created_at, :updated_at).merge(id: id, status: Conversation.statuses.key(row[:status]))
  end
end

def seed_reporting_events(account, conversations)
  rows = conversations.flat_map do |conversation|
    count = RNG.rand(REPORTING_EVENTS_PER_CONVERSATION)
    Array.new(count) do |i|
      name = conversation[:status] == 'resolved' && i.zero? ? 'conversation_resolved' : OTHER_EVENTS.sample(random: RNG)
      ended_at = random_time_between(conversation[:created_at], conversation[:updated_at])
      { name: name, value: RNG.rand(10_000).to_f, account_id: account.id, inbox_id: conversation[:inbox_id], conversation_id: conversation[:id],
        created_at: ended_at, updated_at: ended_at, event_start_time: ended_at - RNG.rand(86_400), event_end_time: ended_at }
    end
  end
  rows.each_slice(BATCH_SIZE) { |batch| ReportingEvent.insert_all(batch) } # rubocop:disable Rails/SkipsModelValidations
end

def message_kind(position, count, status)
  return :activity if status == 'resolved' && position == count - 1 && RNG.rand < 0.7
  return :bot if status == 'resolved' && position == count - 2

  pick_share(TYPE_SHARES)
end

def message_row(account, conversation, kind, at, people)
  type = { incoming: 'incoming', outgoing: 'outgoing', bot: 'outgoing', private: 'outgoing', activity: 'activity' }.fetch(kind)
  sender = { incoming: ['Contact', conversation[:contact_id]], outgoing: ['User', people[:agents].sample(random: RNG).id],
             bot: ['AgentBot', people[:bot].id], private: ['User', people[:agents].sample(random: RNG).id], activity: [nil, nil] }.fetch(kind)
  content = kind == :activity ? 'Conversation was marked resolved by bench agent' : "#{PHRASES.sample(random: RNG)} #{RNG.rand(100_000)}"
  { content: content, processed_message_content: content, account_id: account.id, inbox_id: conversation[:inbox_id],
    conversation_id: conversation[:id], message_type: type, content_type: 'text', private: kind == :private, status: 'sent',
    sender_type: sender[0], sender_id: sender[1], source_id: (RNG.rand(10**6).to_s if kind == :incoming),
    content_attributes: (kind == :bot ? { bot_system_message: RNG.rand < 0.5 } : { in_reply_to: nil }),
    additional_attributes: {}, created_at: at, updated_at: at }
end

# Message timestamps (one per message, spread over each conversation's lifetime, ascending per conversation) and their kinds.
def message_plan(conversations, counts)
  conversations.flat_map do |conversation|
    count = counts.fetch(conversation[:id])
    from = conversation[:created_at].to_f
    span = [conversation[:updated_at].to_f - from, 60.0].max
    times = Array.new(count) { from + (RNG.rand * span) }.sort
    times.each_with_index.map { |at, position| [at, conversation, message_kind(position, count, conversation[:status])] }
  end
end

def attachment_rows(account, messages)
  messages.map do |message_id, kind|
    image = RNG.rand < (kind == :incoming ? 0.75 : 0.4)
    { message_id: message_id, account_id: account.id, file_type: image ? 0 : 3, extension: image ? 'jpg' : 'pdf', created_at: NOW, updated_at: NOW }
  end
end

# Inserts all messages in created_at order (ids follow created_at, every conversation spread over the heap) and gives
# ATTACHMENT_SHARE of each conversation's last non-activity messages an image or a PDF.
def seed_messages(account, conversations, counts, people)
  plan = message_plan(conversations, counts).sort_by!(&:first)
  last_positions = {}
  plan.each_slice(BATCH_SIZE) do |batch|
    rows = batch.map { |at, conversation, kind| message_row(account, conversation, kind, Time.zone.at(at), people) }
    ids = Message.insert_all(rows, returning: %w[id]).rows.flatten # rubocop:disable Rails/SkipsModelValidations
    batch.zip(ids).each { |(_, conversation, kind), id| (last_positions[conversation[:id]] ||= []) << [id, kind] }
    last_positions.each_value { |list| list.shift(list.size - 6) if list.size > 6 }
  end
  seed_attachments(account, last_positions)
end

def seed_attachments(account, last_positions)
  attached = last_positions.values.flat_map { |list| list.reject { |_, kind| kind == :activity }.select { RNG.rand < ATTACHMENT_SHARE } }
  rows = attachment_rows(account, attached)
  ids = insert_returning_ids(Attachment, rows)
  blobs = rows.map do |row|
    next image_blob_row("photo-#{row[:message_id]}") if row[:file_type].zero?

    blob_row("receipt-#{row[:message_id]}.pdf", 'application/pdf', { identified: true, analyzed: true })
  end
  attach_blobs('Attachment', 'file', ids, blobs)
end

def archive_page_ids(user, page)
  Current.user = user
  ConversationFinder.new(user, ARCHIVE.merge(page: page)).perform[:conversations].pluck(:id)
end

# Message count per conversation id: MESSAGES_PER_CONVERSATION at random, HEAVY_MESSAGES for conversations of the Archive pages
# 1 and 2 (one of each never seen by an agent, so every incoming message of it is unread).
def message_counts(conversations, user)
  counts = conversations.to_h { |conversation| [conversation[:id], RNG.rand(MESSAGES_PER_CONVERSATION)] }
  [1, 2].each do |page|
    ids = archive_page_ids(user, page)
    heavy = ids.values_at(2, 9, 17)
    heavy.zip(HEAVY_MESSAGES).each { |id, count| counts[id] = count }
    Conversation.where(id: heavy.first).update_all(agent_last_seen_at: nil) # rubocop:disable Rails/SkipsModelValidations
  end
  counts
end

# Marks half of the users and ONLINE_SHARE of the contacts online until a day after NOW: a presence score in the future outlasts
# OnlineStatusTracker::PRESENCE_DURATION, so both phases render the same availability statuses.
def mark_presence(account)
  user_ids = account.users.order(:id).pluck(:id).select.with_index { |_, i| i.even? }
  user_ids.each { |id| OnlineStatusTracker.set_status(account.id, id, 'online') }
  mark_online(account, 'User', user_ids)
  mark_online(account, 'Contact', account.contacts.order(:id).pluck(:id).select { RNG.rand < ONLINE_SHARE })
end

def mark_online(account, type, ids)
  online_until = (NOW + 1.day).to_i
  Redis::Alfred.zadd(OnlineStatusTracker.presence_key(account.id, type), ids.map { |id| [online_until, id] })
end

# Runs the block with the session statement_timeout raised for the bulk inserts and index build, then restores the configured one.
def with_long_statements(conn)
  statement_timeout = conn.select_value('SHOW statement_timeout')
  conn.execute("SET statement_timeout = '1800s'")
  yield
ensure
  conn.execute("SET statement_timeout = #{conn.quote(statement_timeout)}")
end

def seed_account(conn)
  account = Account.create!(name: BENCH_ACCOUNT)
  people = seed_people(account)
  Current.account = account
  conversations = seed_conversations(account, seed_inboxes(account, people[:admin]), people)
  seed_reporting_events(account, conversations)
  conn.execute('ANALYZE')
  conn.execute('DROP INDEX index_messages_on_content')
  seed_messages(account, conversations, message_counts(conversations, people[:admin]), people)
end

def seed!
  conn = ActiveRecord::Base.connection
  started = Process.clock_gettime(Process::CLOCK_MONOTONIC)
  with_long_statements(conn) do
    ActiveRecord::Base.transaction { seed_account(conn) }
    conn.execute('CREATE INDEX index_messages_on_content ON messages USING gin (content gin_trgm_ops)')
    conn.execute('VACUUM ANALYZE')
  end
  say "Seeded #{BENCH_ACCOUNT} in #{(Process.clock_gettime(Process::CLOCK_MONOTONIC) - started).round} s"
end

def bench_context
  account = Account.find_by!(name: BENCH_ACCOUNT)
  admin = account.users.find_by!(name: 'bench admin')
  Current.account = account
  { account: account, admin: admin, token: admin.access_token.token,
    archive_display_ids: Conversation.where(id: archive_page_ids(admin, 1)).pluck(:display_id) }
end

# Serves requests the way production does: no reload check, cached template lookup, eager-loaded code, no Bullet, no query
# backtraces or verbose query logs, and none of the meta_request (RailsPanel) notification subscribers.
def production_like_runtime!
  Rails.application.reloader.check = -> { false }
  ActionView::Resolver.caching = true
  Rails.application.eager_load!
  Bullet.enable = false if defined?(Bullet)
  ActiveRecord.verbose_query_logs = false
  ActiveRecordQueryTrace.enabled = false if defined?(ActiveRecordQueryTrace)
  notifier = ActiveSupport::Notifications.notifier
  META_REQUEST_EVENTS.flat_map { |event| notifier.listeners_for(event) }.each do |listener|
    source = listener.instance_variable_get(:@delegate).try(:source_location)&.first.to_s
    ActiveSupport::Notifications.unsubscribe(listener) if source.include?('/meta_request')
  end
end

# Makes BEFORE serve the code in production: the frozen list views, no Conversations::ListRowPreloader rows, and the filter
# service preloading every message of the listed conversations.
def install_phase_switch
  original_paths = Api::V1::Accounts::ConversationsController.view_paths
  legacy_paths = ActionView::PathSet.new([LEGACY_VIEWS]) + original_paths
  Conversations::ListRowPreloader.prepend(Module.new { def call = STATE.before ? nil : super })
  Conversations::FilterService.prepend(Module.new { def base_relation = STATE.before ? super.includes(:messages) : super })
  lambda do |phase|
    STATE.before = phase == :before
    Api::V1::Accounts::ConversationsController.view_paths = STATE.before ? legacy_paths : original_paths
  end
end

# Counts the OnlineStatusTracker Redis reads and times, for every request, the controller steps the split reports.
def install_probes
  OnlineStatusTracker.singleton_class.prepend(Module.new do
    def get_presence(...) = (STATE.redis += 1) && super
    def get_status(...) = (STATE.redis += 1) && super
  end)
  probe(ConversationFinder, :perform, :counts)
  probe(Conversations::FilterService, :perform, :counts)
  probe(Api::V1::Accounts::ConversationsController, :process_action, :action)
  probe(Api::V1::Accounts::ConversationsController, :render_to_body, :render)
  ActiveSupport::Notifications.subscribe('sql.active_record') do |_name, started, finished, _id, payload|
    next if payload[:cached] || %w[SCHEMA TRANSACTION].include?(payload[:name])

    STATE.statements << [(finished - started) * 1000, payload[:sql]]
  end
end

# Records the wall time and SQL time spent in +method+ of +klass+ as STATE.steps[step].
def probe(klass, method, step)
  klass.prepend(Module.new do
    define_method(method) do |*args, **options, &block|
      started = Process.clock_gettime(Process::CLOCK_MONOTONIC)
      statements = STATE.statements.size
      super(*args, **options, &block)
    ensure
      STATE.steps[step] = [milliseconds_since(started), STATE.statements.drop(statements).sum(&:first)]
    end
  end)
end

def request(session, context, (kind, params))
  headers = { 'api_access_token' => context[:token] }
  path = "/api/v1/accounts/#{context[:account].id}/conversations"
  return session.get(path, params: params, headers: headers) if kind == :index
  return session.get("#{path}/rows", params: { ids: context[:archive_display_ids] }, headers: headers) if kind == :rows

  filters = [{ attribute_key: 'status', filter_operator: 'equal_to', values: [params[:status]], query_operator: nil }]
  payload = { page: params[:page], payload: filters }
  session.post("#{path}/filter", params: payload.to_json, headers: headers.merge('CONTENT_TYPE' => 'application/json'))
end

def milliseconds_since(started, clock = Process::CLOCK_MONOTONIC)
  (Process.clock_gettime(clock) - started) * 1000
end

def reset_probes
  STATE.redis = 0
  STATE.statements = []
  STATE.steps = {}
  ActiveRecord::Base.connection.clear_query_cache
  GC.start
end

# Serves the request once and returns its measurements.
def serve(session, context, target)
  reset_probes
  allocations = GC.stat(:total_allocated_objects)
  cpu = Process.clock_gettime(Process::CLOCK_PROCESS_CPUTIME_ID)
  started = Process.clock_gettime(Process::CLOCK_MONOTONIC)
  request(session, context, target)
  wall = milliseconds_since(started)
  raise "#{target.inspect} answered #{session.response.status}" unless session.response.status == 200

  { wall: wall, cpu: milliseconds_since(cpu, Process::CLOCK_PROCESS_CPUTIME_ID), allocations: GC.stat(:total_allocated_objects) - allocations,
    redis: STATE.redis, statements: STATE.statements, steps: STATE.steps.dup, body: session.response.body }
end

# Serves the request once to warm up, then RUNS times; returns the run of median server (action) time.
def measure(session, context, target)
  serve(session, context, target)
  runs = Array.new(RUNS) { serve(session, context, target) }
  runs.sort_by { |run| run[:steps][:action].first }[RUNS / 2].merge(actions: runs.map { |run| run[:steps][:action].first.round })
end

def split(run)
  action, action_sql = run[:steps][:action]
  counts, counts_sql = run[:steps].fetch(:counts, [0, 0])
  render, render_sql = run[:steps][:render]
  format('counts %<c>.0f (sql %<cs>.0f) | rest of the action %<r>.0f (sql %<rs>.0f) | render %<v>.0f (sql %<vs>.0f)',
         c: counts, cs: counts_sql, r: action - counts - render, rs: action_sql - counts_sql - render_sql, v: render, vs: render_sql)
end

def report_run(phase, label, run)
  action, sql = run[:steps][:action]
  say format('%<phase>-6s %<label>-22s server %<action>6.1f ms (runs %<runs>s)  wall %<wall>6.1f  ruby cpu %<cpu>6.1f  ' \
             'sql %<count>3d (%<sql>5.1f ms)  alloc %<alloc>7d  redis %<redis>2d  %<bytes>d bytes',
             phase: phase.upcase, label: label, action: action, runs: run[:actions].join(','), wall: run[:wall], cpu: run[:cpu],
             count: run[:statements].size, sql: sql, alloc: run[:allocations], redis: run[:redis], bytes: run[:body].bytesize)
  say "       #{' ' * 22} split: #{split(run)}"
end

def report_shapes(phase, run)
  say "\n#{phase.upcase} Archive page 1: statements by shape (total ms, count, shape)"
  run[:statements].group_by { |_, sql| sql.gsub(/'[^']*'|\b\d+\b/, '?').gsub(/\(\?(, \?)*\)/, '(?..)').squish.truncate(140) }
                  .sort_by { |_, list| -list.sum(&:first) }.first(14)
                  .each { |shape, list| say format('%<ms>8.1f ms %<count>4d x  %<shape>s', ms: list.sum(&:first), count: list.size, shape: shape) }
end

def explain(title, sql, binds = [])
  say "\n-- EXPLAIN (ANALYZE, BUFFERS): #{title}"
  say ActiveRecord::Base.connection.exec_query("EXPLAIN (ANALYZE, BUFFERS) #{sql}", 'EXPLAIN', binds).rows.join("\n")
end

# EXPLAINs the batched per-conversation queries of an Archive page 1 request, in the order Conversations::ListRowPreloader runs them.
def explain_batched(session, context)
  captured = []
  capture = ->(*, payload) { captured << payload if payload[:sql].include?(Conversations::ListRowPreloader::LISTED_COLUMNS) }
  ActiveSupport::Notifications.subscribed(capture, 'sql.active_record') { request(session, context, TARGETS['Archive page 1']) }
  titles = ['unread count', 'latest unread messages', 'last message', 'last non-activity message']
  captured.zip(titles).each { |payload, title| explain("batched #{title}, Archive page 1", payload[:sql], payload[:binds]) }
end

# EXPLAINs, for contrast, the unread count the production code ran on its own for the largest never-seen conversation of
# Archive page 1.
def explain_per_row_unread(context)
  Current.account = context[:account]
  conversations = Conversation.where(id: archive_page_ids(context[:admin], 1), agent_last_seen_at: nil)
  heavy = conversations.max_by { |conversation| conversation.messages.count }
  explain("production per-row unread count, conversation #{heavy.id} (#{heavy.messages.count} messages, never seen)",
          heavy.unread_messages.where(account_id: heavy.account_id).incoming.except(:order).select('COUNT(*)').to_sql)
end

def report_identity(results)
  identical = TARGETS.keys.map { |label| "#{label}: #{results[:before][label][:body] == results[:after][label][:body]}" }
  say "\nBEFORE and AFTER bodies byte-identical -- #{identical.join(', ')}"
end

def run_benchmark
  production_like_runtime!
  switch_phase = install_phase_switch
  install_probes
  context = bench_context
  mark_presence(context[:account])
  session = ActionDispatch::Integration::Session.new(Rails.application)
  results = %i[before after].index_with do |phase|
    switch_phase.call(phase)
    TARGETS.transform_values { |target| measure(session, context, target) }.each { |label, run| report_run(phase, label, run) }
  end
  report_identity(results)
  %i[before after].each { |phase| report_shapes(phase, results[phase]['Archive page 1']) }
  explain_batched(session, context)
  explain_per_row_unread(context)
end

META_REQUEST_EVENTS = %w[sql.active_record render_partial.action_view render_template.action_view process_action.action_controller
                         process_action.action_controller.exception cache_read.active_support cache_generate.active_support
                         cache_fetch_hit.active_support cache_write.active_support cache_delete.active_support cache_exist?.active_support].freeze
TARGETS = { 'Archive page 1' => [:index, ARCHIVE.merge(page: 1)], 'Archive page 2' => [:index, ARCHIVE.merge(page: 2)],
            'Open page 1' => [:index, OPEN_TAB.merge(page: 1)], 'Filter resolved page 1' => [:filter, { status: 'resolved', page: 1 }],
            'Filter resolved page 2' => [:filter, { status: 'resolved', page: 2 }], 'Rows of Archive page 1' => [:rows, {}] }.freeze
STATE = Struct.new(:before, :redis, :statements, :steps).new(false, 0, [], {})

seed! unless Account.exists?(name: BENCH_ACCOUNT)
run_benchmark
