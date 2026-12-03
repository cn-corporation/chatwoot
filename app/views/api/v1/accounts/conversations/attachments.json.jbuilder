json.meta do
  json.total_count @attachments_count
end

senders = {}
json.payload @attachments do |attachment|
  data = attachment.push_event_data
  json.message_id data[:message_id]
  json.thumb_url data[:thumb_url]
  json.data_url data[:data_url]
  json.file_size data[:file_size]
  json.file_type data[:file_type]
  json.extension data[:extension]
  json.width data[:width]
  json.height data[:height]
  json.created_at attachment.message.created_at.to_i
  sender = attachment.message.sender
  json.sender(senders[sender] ||= sender.push_event_data) if sender
end
