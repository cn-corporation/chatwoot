module SupportWorkflowLock
  extend ActiveSupport::Concern

  included do
    class_attribute :support_workflow_locked_reads, instance_accessor: false, default: []
    around_action :with_support_workflow
    rescue_from Retention::Workflow::Conflict do |error|
      render json: { error: error.message }, status: :conflict
    end
  end

  class_methods do
    # Keeps the conversation row lock for the given GET actions: actions that write, or whose response embeds data of the
    # conversation's workflow sessions that they cannot bound by the workflow epoch the conversation was read with.
    def lock_support_workflow_reads(*actions)
      self.support_workflow_locked_reads = support_workflow_locked_reads + actions.map(&:to_s)
    end
  end

  private

  def with_support_workflow(&)
    display_id = params[:conversation_id] || params[:id]
    return yield unless display_id

    record = Current.account.conversations.find_by!(display_id: display_id)
    return enter_support_workflow(record, &) unless lock_support_workflow?

    record.with_lock { enter_support_workflow(record, &) }
  end

  # Whether the action runs inside a transaction holding the conversation row lock, with the conversation re-read under the lock.
  # Every request that is not a GET does. A GET only reads: it runs the same checks on the conversation as found, without a lock or
  # transaction, and whatever it returns of the conversation's messages is bounded by the workflow epoch the conversation was found
  # with (MessageFinder, the recent messages, AttachmentFinder), so a retention session started meanwhile cannot leak into it. GET
  # actions declared with lock_support_workflow_reads keep the lock.
  def lock_support_workflow?
    !request.get? || self.class.support_workflow_locked_reads.include?(action_name)
  end

  def enter_support_workflow(record)
    raise Retention::Workflow::Conflict, I18n.t('retention.errors.active') if record.retention_active?

    validate_support_epoch!(record)
    @conversation = record
    yield
  end

  def validate_support_epoch!(record)
    expected = request.headers['X-Chatwoot-Workflow-Epoch']
    stale = expected.present? && expected.to_i != record.workflow_epoch
    missing = Current.user.is_a?(AgentBot) && record.workflow_epoch.positive? && expected.blank?
    raise Retention::Workflow::Conflict, I18n.t('retention.errors.changed') if stale || missing
  end
end
