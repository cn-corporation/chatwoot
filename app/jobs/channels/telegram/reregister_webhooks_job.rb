# Points every Telegram bot's webhook at this installation after a deploy. Every Sidekiq process enqueues it on
# startup, so only the first run within LOCK_TTL does the work: parallel runs raced each other into Telegram's rate
# limit and left bots without a webhook.
class Channels::Telegram::ReregisterWebhooksJob < ApplicationJob
  queue_as :low

  LOCK_KEY = 'channels:telegram:reregister_webhooks'.freeze
  LOCK_TTL = 5.minutes

  def perform
    return unless Redis::Alfred.set(LOCK_KEY, Time.current.to_i, nx: true, ex: LOCK_TTL.to_i)

    Channel::Telegram.find_each do |channel|
      channel.updated_at = Time.current
      channel.save!
    rescue StandardError => e
      Rails.logger.error "[TelegramReregisterWebhooks] channel##{channel.id} failed: #{e.message}"
    end
  end
end
