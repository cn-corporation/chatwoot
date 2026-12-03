# Prepended to ActiveStorage::Blobs::RedirectController and ActiveStorage::Representations::RedirectController.
#
# With the Disk service the stock redirect hands the browser a signed, expiring /rails/active_storage/disk URL
# that changes on every regeneration and is answered with max-age=0, so the same immutable file is downloaded
# again each time it is viewed. For Disk-backed blobs this serves the file straight from the stable
# signed-id URL with a private cache lifetime and validators (ETag and Last-Modified). Other services keep the
# stock redirect. Only 200, 206 and 304 responses are cacheable (including the 304 Rack::Files answers on its own
# for If-Modified-Since); every other response is sent as no-store.
module CacheableDiskServing
  include ActiveStorage::FileServer

  CACHE_TTL = 30.days
  DISPOSITIONS = %w[attachment inline].freeze
  CACHEABLE_STATUSES = [200, 206, 304].freeze

  # Serves the file inline for Disk services, otherwise falls back to the stock redirect.
  def show
    target = disk_target
    return super unless target
    return not_found unless File.file?(target[:path])

    request.session_options[:skip] = true
    apply_cache_headers
    return unless stale?(strong_etag: target[:etag], last_modified: File.mtime(target[:path]))

    serve_file target[:path], content_type: target[:content_type], disposition: target[:disposition]
    forbid_caching unless CACHEABLE_STATUSES.include?(response.status)
  rescue Errno::ENOENT
    not_found
  end

  private

  def apply_cache_headers
    expires_in CACHE_TTL, public: false
    response.cache_control[:extras] = ['immutable']
    response.headers['Accept-Ranges'] = 'bytes'
  end

  def forbid_caching
    response.cache_control.clear
    response.cache_control[:no_store] = true
    response.headers.delete('ETag')
    response.headers.delete('Last-Modified')
  end

  def not_found
    head :not_found
    forbid_caching
  end

  def disk_target
    source = cacheable_source
    return unless source && source[:service].is_a?(ActiveStorage::Service::DiskService)

    source.merge(path: source[:service].path_for(source[:key]), etag: [source[:key], source[:content_type], source[:disposition]].join('|'))
  end

  def cacheable_source
    @representation ? representation_source : blob_source
  end

  def blob_source
    servable_source(@blob, @blob.key, @blob.filename, @blob.service)
  end

  def representation_source
    return unless [ActiveStorage::Variant, ActiveStorage::VariantWithRecord].any? { |klass| @representation.is_a?(klass) }
    return if @representation.key.blank?

    servable_source(@representation, @representation.key, @representation.filename, @representation.blob.service)
  end

  def servable_source(servable, key, filename, service)
    {
      service: service, key: key, content_type: servable.content_type_for_serving,
      disposition: content_disposition_for(servable.forced_disposition_for_serving || params[:disposition], filename)
    }
  end

  def content_disposition_for(type, filename)
    ActionDispatch::Http::ContentDisposition.format(disposition: type.to_s.presence_in(DISPOSITIONS) || 'inline', filename: filename.sanitized)
  end
end
