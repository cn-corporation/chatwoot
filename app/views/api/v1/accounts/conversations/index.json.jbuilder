json.data do
  json.meta do
    json.mine_count @conversations_count[:mine_count]
    json.assigned_count @conversations_count[:assigned_count]
    json.unassigned_count @conversations_count[:unassigned_count]
    json.all_count @conversations_count[:all_count]
    json.pending_count @conversations_count[:pending_count]
    json.stand_by_count @conversations_count[:stand_by_count]
    json.resolved_count @conversations_count[:resolved_count]
  end
  json.payload do
    json.array! @conversations do |conversation|
      json.partial! 'api/v1/conversations/partials/conversation', formats: [:json], conversation: conversation, list_rows: @list_rows
    end
  end
end