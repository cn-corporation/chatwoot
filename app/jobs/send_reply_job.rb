class SendReplyJob < ApplicationJob
  queue_as :high

  CHANNEL_SERVICES = {
    'Channel::TwitterProfile' => ::Twitter::SendOnTwitterService,
    'Channel::TwilioSms' => ::Twilio::SendOnTwilioService,
    'Channel::Line' => ::Line::SendOnLineService,
    'Channel::Telegram' => ::Telegram::SendOnTelegramService,
    'Channel::Whatsapp' => ::Whatsapp::SendOnWhatsappService,
    'Channel::Sms' => ::Sms::SendOnSmsService,
    'Channel::Instagram' => ::Instagram::SendOnInstagramService,
    'Channel::Email' => ::Email::SendOnEmailService,
    'Channel::WebWidget' => ::Messages::SendEmailNotificationService,
    'Channel::Api' => ::Messages::SendEmailNotificationService
  }.freeze

  TRANSACTIONAL_CHANNELS = %w[Channel::Email Channel::FacebookPage Channel::Instagram].freeze

  # Delivers under the conversation's delivery lock (Conversations::DeliveryLock), never under its row lock. Other jobs
  # for the conversation wait for the lock; retention entry, completion and retention message edits and deletions only
  # try it and are refused (409) while a send holds it. So the workflow check and the provider call are atomic with
  # respect to those transitions and to other deliveries in the conversation: a queued support send cannot escape into a
  # later workflow, and a job that waited behind a delivery of the same message reloads it, finds its source_id and sends
  # nothing. A retention send stays deliverable while its session is active, and the session cannot complete mid-send.
  def perform(message_id)
    message = Message.find(message_id)
    Conversations::DeliveryLock.hold(message.conversation_id) { deliver(message.reload) }
  end

  private

  # Most services write the message at most once, after their last provider call, so they run outside any transaction
  # and neither agents nor the event log wait on their sends. The services of TRANSACTIONAL_CHANNELS write once per part
  # sent, or inside their own rescue, so they keep one transaction around the send: a raise or interrupt after a write
  # rolls it back and the retry sends the whole message again, as when every send ran inside the conversation row lock.
  def deliver(message)
    return unless deliverable_in_workflow?(message)

    channel_name = message.conversation.inbox.channel.class.to_s
    return send_on_channel(message, channel_name) unless TRANSACTIONAL_CHANNELS.include?(channel_name)

    Message.transaction { send_on_channel(message, channel_name) }
  end

  def send_on_channel(message, channel_name)
    return send_on_facebook_page(message) if channel_name == 'Channel::FacebookPage'

    service_class = CHANNEL_SERVICES[channel_name]
    return unless service_class

    service_class.new(message: message).perform
  end

  def deliverable_in_workflow?(message)
    if message.retention_session_id.present?
      message.retention_session_id == message.conversation.active_retention_session_id
    else
      !message.conversation.retention_active? && message.workflow_epoch == message.conversation.workflow_epoch
    end
  end

  def send_on_facebook_page(message)
    if message.conversation.additional_attributes['type'] == 'instagram_direct_message'
      ::Instagram::Messenger::SendOnInstagramService.new(message: message).perform
    else
      ::Facebook::SendOnFacebookService.new(message: message).perform
    end
  end
end
