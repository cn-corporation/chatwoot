class AttachmentFinder
  RESULTS_PER_PAGE = 100
  PRELOADS = [{ file_attachment: :blob }, { message: [:inbox, { sender: [:account_users, { avatar_attachment: :blob }] }] }].freeze

  def initialize(conversation, params)
    @conversation = conversation
    @params = params
  end

  # The requested page of the conversation's attachments, loaded with the files, messages, inboxes and senders their JSON reads.
  def perform
    conversation_attachments.preload(PRELOADS).order(created_at: :desc).page(@params[:page]).per(RESULTS_PER_PAGE).load
  end

  private

  # The attachments of the conversation's messages up to the workflow epoch the conversation was loaded with. A message's epoch never
  # exceeds its conversation's current one, so this only leaves out attachments of messages written after a retention session started
  # or ended since the conversation was read.
  def conversation_attachments
    @conversation.attachments.where(messages: { workflow_epoch: ..@conversation.workflow_epoch })
  end
end
