# Prunes the event log on a schedule so cw_events stays within its retention window even when no consumer polls the
# events endpoint. EventLog::Pruner keeps its own throttle and advisory lock.
class EventLog::PruneJob < ApplicationJob
  queue_as :scheduled_jobs

  def perform
    EventLog::Pruner.call
  end
end
