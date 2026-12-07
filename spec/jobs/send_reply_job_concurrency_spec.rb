require 'rails_helper'

RSpec.describe SendReplyJob do
  self.use_transactional_tests = false

  let!(:preexisting_config_ids) { InstallationConfig.ids }
  let!(:account) { create(:account) }
  let!(:channel) { create(:channel_telegram, account: account, bot_token: "concurrency-#{SecureRandom.hex(8)}") }
  let!(:conversation) { create(:conversation, account: account, inbox: channel.inbox, additional_attributes: { chat_id: '123' }) }
  let!(:agent) { create(:user, account: account, role: :administrator) }
  let(:entered) { Queue.new }
  let(:release) { Queue.new }
  let(:left) { Queue.new }
  let(:edit_entered) { Queue.new }
  let(:edit_release) { Queue.new }
  let(:threads) { [] }
  let(:thread_pids) { Concurrent::Array.new }

  after do
    stop_threads
  ensure
    delete_created_rows
  end

  def delete_created_rows
    id = account.id
    users = "SELECT user_id FROM account_users WHERE account_id = #{id}"
    inboxes = "SELECT id FROM inboxes WHERE account_id = #{id}"
    ActiveRecord::Base.transaction do
      execute_all("UPDATE conversations SET active_retention_session_id = NULL WHERE account_id = #{id}",
                  "DELETE FROM messages WHERE account_id = #{id}", "DELETE FROM retention_sessions WHERE account_id = #{id}",
                  "DELETE FROM contact_inboxes WHERE inbox_id IN (#{inboxes})", "DELETE FROM inbox_members WHERE inbox_id IN (#{inboxes})",
                  "DELETE FROM access_tokens WHERE owner_type = 'User' AND owner_id IN (#{users})", "DELETE FROM users WHERE id IN (#{users})",
                  "DELETE FROM audits WHERE associated_type = 'Account' AND associated_id = #{id}")
      execute_all(*(account_tables - %w[cw_events cw_event_prune_marks]).map { |table| "DELETE FROM #{table} WHERE account_id = #{id}" })
      InstallationConfig.where.not(id: preexisting_config_ids).delete_all
      execute_all("DELETE FROM accounts WHERE id = #{id}", "DELETE FROM cw_events WHERE account_id = #{id}",
                  "DELETE FROM cw_event_prune_marks WHERE account_id = #{id}", "DROP SEQUENCE IF EXISTS conv_dpid_seq_#{id}, camp_dpid_seq_#{id}")
    end
  end

  def account_tables
    ActiveRecord::Base.connection.select_values(<<~SQL.squish)
      SELECT DISTINCT c.relname FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid
      WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind IN ('r', 'p') AND a.attname = 'account_id' AND NOT a.attisdropped
    SQL
  end

  def execute_all(*statements)
    statements.each { |statement| ActiveRecord::Base.connection.execute(statement) }
  end

  def outgoing_message(target = conversation)
    create(:message, account: account, inbox: target.inbox, conversation: target, message_type: :outgoing, content: 'Hello', sender: agent)
  end

  # Stubs Telegram's sendMessage with a call that reports to `entered` (the value of `observe`, if given, called on the
  # job's thread), blocks until `release` gets a value (at most 5 s), then reports to `left` and accepts the message.
  def stub_telegram(observe = nil)
    entered = self.entered
    release = self.release
    left = self.left
    stub_request(:post, "#{channel.telegram_api_url}/sendMessage").to_return do
      entered << (observe ? observe.call : true)
      release.pop(timeout: 5)
      left << true
      { status: 200, body: { ok: true, result: { message_id: 42 } }.to_json, headers: { 'Content-Type' => 'application/json' } }
    end
  end

  # Stubs Telegram's editMessageText with a call that reports to `edit_entered`, blocks until `edit_release` gets a value
  # (at most 5 s), then accepts the edit.
  def stub_telegram_edit
    entered = edit_entered
    release = edit_release
    stub_request(:post, "#{channel.telegram_api_url}/editMessageText").to_return do
      entered << true
      release.pop(timeout: 5)
      { status: 200, body: { ok: true, result: {} }.to_json, headers: { 'Content-Type' => 'application/json' } }
    end
  end

  def in_thread
    pids = thread_pids
    thread = Thread.new do
      Thread.current.report_on_exception = false
      ActiveRecord::Base.connection_pool.with_connection do |connection|
        pids << connection.select_value('SELECT pg_backend_pid()')
        yield
      end
    end
    threads << thread
    thread
  end

  def run_job(message)
    in_thread { described_class.perform_now(message.id) }
  end

  # Joins the thread with a timeout; re-raises whatever the thread raised.
  def finish(thread)
    raise 'thread did not finish' unless thread.join(10)
  end

  def stop_threads
    5.times do
      release << true
      edit_release << true
    end
    threads.each do |thread|
      thread.join(5)
    rescue StandardError, Interrupt
      nil
    ensure
      thread.kill
    end
  end

  def await(queue)
    queue.pop(timeout: 5).tap { |value| raise 'timed out waiting for the provider call' if value.nil? }
  end

  # Waits until some session of this database waits on a lock, or until another provider call has started.
  def await_queued_job
    deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + 5
    until delivery_lock_waiters.positive? || !entered.empty?
      raise 'timed out waiting for the job to queue' if Process.clock_gettime(Process::CLOCK_MONOTONIC) > deadline

      sleep 0.02
    end
  end

  def delivery_lock_waiters
    ActiveRecord::Base.uncached do
      ActiveRecord::Base.connection.select_value(<<~SQL.squish)
        SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND classid = #{Conversations::DeliveryLock::NAMESPACE}
          AND objid = #{conversation.id} AND objsubid = 2 AND pid = ANY('{#{thread_pids.join(',')}}'::int[])
      SQL
    end
  end

  def conversation_row_lockable?
    Conversation.transaction do
      Conversation.connection.execute("SET LOCAL lock_timeout = '200ms'")
      Conversation.find(conversation.id).with_lock { true }
    end
  rescue ActiveRecord::LockWaitTimeout
    false
  end

  def delivery_lock_available?
    key = "#{Conversations::DeliveryLock::NAMESPACE}, #{conversation.id}"
    connection = ActiveRecord::Base.connection
    connection.select_value("SELECT pg_try_advisory_lock(#{key})").tap do |locked|
      connection.select_value("SELECT pg_advisory_unlock(#{key})") if locked
    end
  end

  def delivery_lock_held?
    ActiveRecord::Base.uncached do
      ActiveRecord::Base.connection.select_value(<<~SQL.squish)
        SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted
          AND classid = #{Conversations::DeliveryLock::NAMESPACE} AND objid = #{conversation.id} AND objsubid = 2)
      SQL
    end
  end

  def with_statement_timeout(value)
    connection = ActiveRecord::Base.connection
    previous = connection.select_value('SHOW statement_timeout')
    connection.execute("SET statement_timeout = #{connection.quote(value)}")
    yield
  ensure
    connection.execute("SET statement_timeout = #{connection.quote(previous)}")
  end

  def enter_retention
    Retention::EntryService.new(Conversation.find(conversation.id)).perform(started_by: agent)
  end

  def receive_text(text, id: 1)
    params = { message: { message_id: id, text: text, date: Time.current.to_i,
                          from: { id: 782, first_name: 'Customer', username: 'customer' }, chat: { id: 782, type: 'private' } } }
    Telegram::IncomingMessageService.new(inbox: channel.inbox, params: params.with_indifferent_access).perform
    channel.inbox.conversations.joins(:contact_inbox).where(contact_inboxes: { source_id: '782' }).order(:id).first.reload
  end

  it 'holds no transaction, xid or conversation row lock while the provider is called' do
    message = outgoing_message
    stub_telegram(lambda do
      connection = ActiveRecord::Base.connection
      [connection.transaction_open?, connection.select_value('SELECT pg_current_xact_id_if_assigned()::text'),
       connection.select_value('SELECT pg_backend_pid()')]
    end)
    job = run_job(message)
    in_transaction, xid, pid = await(entered)
    row_lockable = conversation_row_lockable?
    backend_xid = ActiveRecord::Base.connection.select_value("SELECT backend_xid::text FROM pg_stat_activity WHERE pid = #{pid}")
    release << true
    finish(job)

    expect(in_transaction: in_transaction, xid: xid, backend_xid: backend_xid).to eq(in_transaction: false, xid: nil, backend_xid: nil)
    expect(row_lockable).to be(true)
    expect(message.reload.source_id).to eq('42')
  end

  it 'does not hold back the event log during a send' do
    reader = EventLog::Reader.new(account_id: account.id)
    message = outgoing_message
    cursor = reader.read(cursor: nil, limit: 1).cursor
    stub_telegram
    job = run_job(message)
    await(entered)
    other = create(:conversation, account: account, inbox: channel.inbox)
    meanwhile = create(:message, account: account, inbox: channel.inbox, conversation: other, content: 'Meanwhile')
    page = reader.read(cursor: cursor, limit: 100)
    release << true
    finish(job)

    expect(page.events.select { |event| event[:kind] == 'message' }.pluck(:record_id)).to include(meanwhile.id)
    expect(page.oldest_open_tx_age_ms).to eq(0)
  end

  it 'refuses retention entry while a support send is in flight and allows it afterwards' do
    message = outgoing_message
    stub_telegram
    job = run_job(message)
    await(entered)

    expect { enter_retention }.to raise_error(Retention::Workflow::Conflict, I18n.t('retention.errors.automation_busy'))
    release << true
    finish(job)
    expect(message.reload.source_id).to eq('42')
    enter_retention
    expect(conversation.reload).to be_retention_active
  end

  it 'skips a support message when the job waited behind an uncommitted entry' do
    message = outgoing_message
    telegram = stub_telegram
    claimed = Queue.new
    resume = Queue.new
    allow(Retention::EntryService).to receive(:new).and_wrap_original do |build, *args|
      build.call(*args).tap do |service|
        allow(service).to receive(:validate_entry!).and_wrap_original do |validate|
          validate.call.tap do
            claimed << true
            resume.pop(timeout: 5)
          end
        end
      end
    end
    entry = in_thread { enter_retention }
    await(claimed)
    job = run_job(message)
    await_queued_job
    resume << true
    finish(entry)
    finish(job)

    expect(telegram).not_to have_been_requested
    expect(conversation.reload).to be_retention_active
    expect(message.reload.source_id).to be_nil
  end

  it 'delivers once when two jobs run for the same message (I4)' do
    message = outgoing_message
    telegram = stub_telegram
    first = run_job(message)
    await(entered)
    second = run_job(message)
    await_queued_job
    release << true
    finish(first)
    finish(second)

    expect(telegram).to have_been_requested.once
    expect(message.reload.source_id).to eq('42')
  end

  it 'releases the delivery lock when the provider raises or the thread is interrupted' do
    message = outgoing_message
    stub_request(:post, "#{channel.telegram_api_url}/sendMessage").to_raise(Net::ReadTimeout)
    expect { finish(run_job(message)) }.to raise_error(Net::ReadTimeout)
    after_raise = delivery_lock_available?

    stub_telegram
    job = run_job(message)
    await(entered)
    job.raise(Sidekiq::Shutdown)
    expect { finish(job) }.to raise_error(Sidekiq::Shutdown)
    after_interrupt = delivery_lock_available?

    expect(after_raise: after_raise, after_interrupt: after_interrupt).to eq(after_raise: true, after_interrupt: true)
  end

  it 'releases the lock when a job is interrupted while waiting for it' do
    stub_telegram
    sending = run_job(outgoing_message)
    await(entered)
    ran = Queue.new
    waiting = in_thread { Conversations::DeliveryLock.hold(conversation.id) { ran << true } }
    await_queued_job
    waiting.raise(Sidekiq::Shutdown)
    release << true
    finish(sending)

    expect { finish(waiting) }.to raise_error(Sidekiq::Shutdown)
    expect(ran).to be_empty
    expect(delivery_lock_held?).to be(false)
  end

  it 'releases the lock when an interrupt lands right after it is granted' do
    allow(ActiveRecord::Base.connection).to receive(:select_value).and_wrap_original do |select_value, sql, *args|
      select_value.call(sql, *args).tap { raise Sidekiq::Shutdown if sql.include?('pg_advisory_lock(') }
    end
    ran = []

    expect { Conversations::DeliveryLock.hold(conversation.id) { ran << true } }.to raise_error(Sidekiq::Shutdown)
    expect(ran).to be_empty
    expect(delivery_lock_held?).to be(false)
  end

  it 'gives up a lock wait at the statement timeout without unlocking or logging' do
    message = outgoing_message
    stub_telegram
    sending = run_job(message)
    await(entered)
    allow(Rails.logger).to receive(:error)
    ran = []
    expect do
      with_statement_timeout('300ms') do
        expect { Conversations::DeliveryLock.hold(conversation.id) { ran << true } }.to raise_error(ActiveRecord::QueryCanceled)
      end
    end.not_to output(/don't own/).to_stderr_from_any_process
    still_held = delivery_lock_held?
    release << true
    finish(sending)

    expect(ran: ran, still_held: still_held).to eq(ran: [], still_held: true)
    expect(Rails.logger).not_to have_received(:error)
    expect(message.reload.source_id).to eq('42')
  end

  it 'takes the lock without an unknown result type warning' do
    ActiveRecord::Base.connection.reload_type_map

    expect { Conversations::DeliveryLock.hold(conversation.id) { nil } }.not_to output(/unknown OID/).to_stderr
  end

  it 'retries a Telegram /start rtn launch instead of entering while a send is in flight' do
    stub_request(:any, /api.telegram.org/).to_return(status: 200, body: '{}', headers: { 'Content-Type' => 'application/json' })
    customer_conversation = receive_text('Support first')
    message = outgoing_message(customer_conversation)
    stub_telegram
    job = run_job(message)
    await(entered)

    expect { receive_text('/start rtn', id: 2) }.to raise_error(Retention::Workflow::Conflict)
    expect(customer_conversation.messages.where(source_id: '2')).to be_empty
    release << true
    finish(job)
    expect(receive_text('/start rtn', id: 2)).to be_retention_active
  end

  it 'takes the lock inside a query cache' do
    observed = []
    ActiveRecord::Base.cache do
      2.times do
        Conversations::DeliveryLock.hold(conversation.id) { observed << delivery_lock_held? }
        observed << delivery_lock_held?
      end
    end

    expect(observed).to eq([true, false, true, false])
  end

  context 'with agent requests', type: :request do
    let(:headers) { agent.create_new_auth_token }
    let(:retention_path) { "/api/v1/accounts/#{account.id}/retention/conversations/#{conversation.display_id}" }

    def prepare_retention
      stub_const('ENV', ENV.to_h.merge('CHATWOOT_RETENTION_SECRET' => 'retention-test-secret',
                                       'CHATWOOT_EXTRA_API_URL' => 'http://retention-extra.test'))
      RetentionSnapshotStoreStub.new
      account.account_users.find_by!(user: agent).update!(retention_member: true)
      create(:inbox_member, inbox: channel.inbox, user: agent)
    end

    def send_retention(content, session_id: nil)
      Retention::Workflow.new(Conversation.find(conversation.id), agent)
                         .send_message(content: content, request_id: SecureRandom.uuid, session_id: session_id)
    end

    def delivered_retention_message(content)
      send_retention(content).tap { |message| message.update!(source_id: '41') }
    end

    def edit_retention(message, content)
      params = { session_id: message.retention_session_id, expected_content: message.content, content: content }
      patch "#{retention_path}/messages/#{message.id}", headers: headers, params: params, as: :json
    end

    def telegram_ok(method)
      stub_request(:post, "#{channel.telegram_api_url}/#{method}")
        .to_return(status: 200, body: { ok: true, result: {} }.to_json, headers: { 'Content-Type' => 'application/json' })
    end

    it "serves an agent's non-GET conversation request during a send" do
      message = outgoing_message
      headers
      stub_telegram
      job = run_job(message)
      await(entered)
      post "/api/v1/accounts/#{account.id}/conversations/#{conversation.display_id}/toggle_priority",
           params: { priority: 'high' }, headers: headers, as: :json
      still_sending = left.empty?
      release << true
      finish(job)

      expect(response).to have_http_status(:ok)
      expect(still_sending).to be(true)
      expect(conversation.reload.priority).to eq('high')
    end

    it 'refuses completion while a late job for a failed retention message is sending (I3)' do
      prepare_retention
      message = send_retention('Hello')
      message.update!(status: :failed)
      complete_path = "#{retention_path}/complete"
      params = { session_id: message.retention_session_id }
      headers
      stub_telegram
      job = run_job(message)
      await(entered)
      post complete_path, headers: headers, params: params, as: :json
      during_send = [response.status, response.parsed_body['error']]
      release << true
      finish(job)
      post complete_path, headers: headers, params: params, as: :json

      expect(during_send).to eq([409, I18n.t('retention.errors.delivery_pending')])
      expect(response).to have_http_status(:ok)
      expect(message.reload.source_id).to eq('42')
    end

    it 'refuses a Telegram edit of a retention message while a send is in flight' do
      prepare_retention
      delivered = delivered_retention_message('First')
      pending = send_retention('Second', session_id: delivered.retention_session_id)
      telegram_edit = telegram_ok('editMessageText')
      headers
      stub_telegram
      job = run_job(pending)
      await(entered)
      edit_retention(delivered, 'Updated')
      during_send = [response.status, response.parsed_body['error']]
      release << true
      finish(job)

      expect(during_send).to eq([409, I18n.t('retention.errors.sending_in_progress')])
      expect(telegram_edit).not_to have_been_requested
      expect(delivered.reload.content).to eq('First')
      expect(pending.reload.source_id).to eq('42')
    end

    it 'a send queued behind an in-flight edit waits and delivers once' do
      prepare_retention
      delivered = delivered_retention_message('First')
      pending = send_retention('Second', session_id: delivered.retention_session_id)
      stub_telegram_edit
      telegram_send = stub_telegram
      editing = in_thread do
        Retention::Workflow.new(Conversation.find(conversation.id), agent).edit_message(
          message_id: delivered.id, session_id: delivered.retention_session_id, content: 'Updated', expected_content: 'First'
        )
      end
      await(edit_entered)
      job = run_job(pending)
      await_queued_job
      during_edit = { sent: !entered.empty?, waiting_on_delivery_lock: delivery_lock_waiters.positive? }
      edit_release << true
      finish(editing)
      release << true
      finish(job)

      expect(during_edit).to eq(sent: false, waiting_on_delivery_lock: true)
      expect(telegram_send).to have_been_requested.once
      expect(pending.reload.source_id).to eq('42')
      expect(delivered.reload.content).to eq('Updated')
    end

    it 'edits and deletes a retention message as before when no send is in flight' do
      prepare_retention
      delivered = delivered_retention_message('First')
      telegram_edit = telegram_ok('editMessageText')
      telegram_delete = telegram_ok('deleteMessage')

      edit_retention(delivered, 'Updated')
      expect(response).to have_http_status(:ok)
      delete "#{retention_path}/messages/#{delivered.id}", headers: headers, as: :json,
                                                           params: { session_id: delivered.retention_session_id, expected_content: 'Updated' }
      expect(response).to have_http_status(:ok)

      expect(telegram_edit).to have_been_requested.once
      expect(telegram_delete).to have_been_requested.once
      expect(delivered.reload.content).to be_nil
      expect(delivered.content_attributes['retention_revisions'].pluck('action', 'previous_content')).to eq([%w[edit First], %w[delete Updated]])
      expect(delivery_lock_held?).to be(false)
    end
  end
end
