# Captures storage state at the moment MESSAGE_CREATED is dispatched, before any listener sees the message.
module MessageCreatedStorageHelpers
  # Returns an array that is filled, on every MESSAGE_CREATED dispatch, with one boolean per attached file
  # telling whether the file already exists in its storage service.
  def file_presence_on_message_created
    presence = []
    allow(Rails.configuration.dispatcher).to receive(:dispatch).and_wrap_original do |dispatch, event_name, timestamp, data, *rest|
      if event_name == Events::Types::MESSAGE_CREATED
        blobs = data[:message].attachments.select { |attachment| attachment.file.attached? }.map { |attachment| attachment.file.blob }
        presence.concat(blobs.map { |blob| blob.service.exist?(blob.key) })
      end
      dispatch.call(event_name, timestamp, data, *rest)
    end
    presence
  end
end
