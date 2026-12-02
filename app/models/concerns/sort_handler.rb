module SortHandler
  extend ActiveSupport::Concern

  class_methods do
    def sort_on_last_activity_at(sort_direction = :desc)
      order(last_activity_at: sort_direction)
    end

    def sort_on_created_at(sort_direction = :asc)
      order(created_at: sort_direction)
    end

    def sort_on_priority(sort_direction = :desc)
      order(generate_sql_query("priority #{sort_direction.to_s.upcase} NULLS LAST, last_activity_at DESC"))
    end

    def sort_on_waiting_since(sort_direction = :asc)
      order(generate_sql_query("waiting_since #{sort_direction.to_s.upcase} NULLS LAST, created_at ASC"))
    end

    def last_messaged_conversations
      Message.except(:order).select(
        'DISTINCT ON (conversation_id) conversation_id, id, created_at, message_type'
      ).order('conversation_id, created_at DESC')
    end

    def sort_on_last_user_message_at
      order('grouped_conversations.message_type', 'grouped_conversations.created_at ASC')
    end

    # Orders by the later of the conversation's latest conversation_resolved event and its retention archive time (nulls last),
    # then by updated_at. The latest resolve time is looked up per conversation of the relation (LATERAL), not aggregated over
    # every reporting event in the database.
    def sort_on_last_resolved_at(sort_direction = :desc)
      direction = sort_direction.to_s.upcase
      latest_resolved_lookup = ReportingEvent.select('MAX(reporting_events.event_end_time) AS resolved_at')
                                             .where(name: 'conversation_resolved').where('reporting_events.conversation_id = conversations.id').to_sql
      joins("LEFT JOIN LATERAL (#{latest_resolved_lookup}) latest_resolved ON TRUE")
        .order(generate_sql_query("GREATEST(latest_resolved.resolved_at, conversations.retention_archived_at) #{direction} NULLS LAST, " \
                                  "conversations.updated_at #{direction}"))
    end

    private

    def generate_sql_query(query)
      Arel::Nodes::SqlLiteral.new(sanitize_sql_for_order(query))
    end
  end
end
