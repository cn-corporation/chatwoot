require 'rails_helper'

RSpec.describe 'ActiveStorage attachment caching' do
  let(:file_path) { Rails.root.join('spec/assets/avatar.png') }
  let(:blob) { ActiveStorage::Blob.create_and_upload!(io: File.open(file_path), filename: 'avatar.png', content_type: 'image/png') }
  let(:blob_path) { Rails.application.routes.url_helpers.rails_blob_path(blob, only_path: true) }
  let(:variant) { blob.representation(resize_to_fill: [250, nil]) }
  let(:variant_path) { Rails.application.routes.url_helpers.rails_representation_path(variant, only_path: true) }

  describe 'blob redirect route on the Disk service' do
    it 'serves identical bytes directly with private immutable long-lived caching' do
      get blob_path

      expect(response).to have_http_status(:ok)
      expect(response.body.b).to eq(File.binread(file_path))
      expect(response.headers['Content-Type']).to eq('image/png')
      expect(response.headers['Content-Disposition']).to start_with('inline;')
      expect(response.headers['ETag']).to be_present
      expect(response.headers['Set-Cookie']).to be_blank
    end

    it 'is cacheable for 30 days, privately and immutably' do
      get blob_path

      directives = response.headers['Cache-Control'].split(',').map(&:strip)
      expect(directives).to include('private', 'immutable')
      expect(directives).not_to include('public')
      max_age = directives.find { |directive| directive.start_with?('max-age=') }.split('=').last.to_i
      expect(max_age).to eq(30.days.to_i)
    end

    context 'when revalidating' do
      before { get blob_path }

      let(:ok_headers) { response.headers.slice('Cache-Control', 'ETag', 'Last-Modified') }

      it 'answers If-None-Match with a 304 that keeps the cache headers' do
        etag = ok_headers['ETag']
        cache_control = ok_headers['Cache-Control']

        get blob_path, headers: { 'If-None-Match' => etag }

        expect(response).to have_http_status(:not_modified)
        expect(response.body).to be_empty
        expect(response.headers['Cache-Control']).to eq(cache_control)
        expect(response.headers['ETag']).to eq(etag)
      end

      it 'answers If-Modified-Since with a 304 that keeps the cache headers' do
        cache_control = ok_headers['Cache-Control']

        get blob_path, headers: { 'If-Modified-Since' => ok_headers['Last-Modified'] }

        expect(response).to have_http_status(:not_modified)
        expect(response.headers['Cache-Control']).to eq(cache_control)
      end

      it 'answers both validators together with a 304 that keeps the cache headers' do
        cache_control = ok_headers['Cache-Control']

        get blob_path, headers: { 'If-None-Match' => ok_headers['ETag'], 'If-Modified-Since' => ok_headers['Last-Modified'] }

        expect(response).to have_http_status(:not_modified)
        expect(response.headers['Cache-Control']).to eq(cache_control)
      end

      it 'keeps the cache headers on the 304 Rack answers for an equal If-Modified-Since when the ETag differs' do
        cache_control = ok_headers['Cache-Control']

        get blob_path, headers: { 'If-None-Match' => '"other"', 'If-Modified-Since' => ok_headers['Last-Modified'] }

        expect(response).to have_http_status(:not_modified)
        expect(response.headers['Cache-Control']).to eq(cache_control)
        expect(response.headers['ETag']).to eq(ok_headers['ETag'])
      end

      it 'serves the full file when the ETag does not match' do
        get blob_path, headers: { 'If-None-Match' => '"other"' }

        expect(response).to have_http_status(:ok)
      end
    end

    it 'keeps serving byte ranges' do
      get blob_path, headers: { 'Range' => 'bytes=0-9' }

      expect(response).to have_http_status(:partial_content)
      expect(response.body.b).to eq(File.binread(file_path).byteslice(0, 10))
    end

    it 'honours the disposition parameter' do
      get "#{blob_path}?disposition=attachment"

      expect(response.headers['Content-Disposition']).to start_with('attachment;')
    end

    it 'keeps forcing risky content types to be served as binary attachments' do
      html_blob = ActiveStorage::Blob.create_and_upload!(io: StringIO.new('<script>1</script>'), filename: 'a.html', content_type: 'text/html')

      get Rails.application.routes.url_helpers.rails_blob_path(html_blob, only_path: true)

      expect(response.headers['Content-Type']).to eq('application/octet-stream')
      expect(response.headers['Content-Disposition']).to start_with('attachment;')
    end

    it 'does not serve anything without a valid signed id' do
      get blob_path.sub(%r{redirect/[^/]+/}, 'redirect/invalid/')

      expect(response).to have_http_status(:not_found)
    end

    it 'returns an uncacheable 404 when the file is missing on disk' do
      path = blob_path
      blob.service.delete(blob.key)

      get path

      expect(response).to have_http_status(:not_found)
      expect(response.headers['Cache-Control']).to include('no-store')
      expect(response.headers['Cache-Control']).not_to include('immutable')
      expect(response.headers['ETag']).to be_blank
    end

    it 'returns an uncacheable 416 for an unsatisfiable range' do
      get blob_path, headers: { 'Range' => 'bytes=99999999-' }

      expect(response).to have_http_status(:range_not_satisfiable)
      expect(response.headers['Cache-Control']).to include('no-store')
      expect(response.headers['Cache-Control']).not_to include('immutable')
    end

    it 'serves javascript blobs on a non-XHR GET without a cross-origin protection error' do
      js_blob = ActiveStorage::Blob.create_and_upload!(io: StringIO.new('var a = 1;'), filename: 'a.js', content_type: 'text/javascript')

      get Rails.application.routes.url_helpers.rails_blob_path(js_blob, only_path: true)

      expect(response).to have_http_status(:ok)
      expect(response.body).to eq('var a = 1;')
    end

    it 'answers HEAD without a body and with the cache headers' do
      head blob_path

      expect(response).to have_http_status(:ok)
      expect(response.body).to be_empty
      expect(response.headers['Cache-Control']).to include('private', 'immutable')
    end

    it 'rejects a signed id minted for another purpose' do
      wrong = blob.signed_id(purpose: :something_else)

      get "/rails/active_storage/blobs/redirect/#{wrong}/avatar.png"

      expect(response).to have_http_status(:not_found)
    end

    it 'rejects an expired signed id' do
      expired = blob.signed_id(expires_in: 1.minute)

      travel_to(2.minutes.from_now) { get "/rails/active_storage/blobs/redirect/#{expired}/avatar.png" }

      expect(response).to have_http_status(:not_found)
    end
  end

  describe 'representation redirect route on the Disk service' do
    it 'serves the variant directly with private immutable caching and revalidates with 304' do
      get variant_path

      expect(response).to have_http_status(:ok)
      expect(response.headers['Content-Type']).to eq('image/png')
      expect(response.headers['Cache-Control']).to include('private', 'immutable')
      expect(response.headers['Cache-Control']).not_to include('public')
      expect(response.body.b).to eq(variant.processed.download.b)

      get variant_path, headers: { 'If-None-Match' => response.headers['ETag'] }

      expect(response).to have_http_status(:not_modified)
    end
  end

  describe 'representation route edge cases' do
    it 'rejects a tampered variation key' do
      get variant_path.sub(%r{(redirect/[^/]+/)(.)}, '\\1x\\2')

      expect(response).to have_http_status(:not_found)
    end

    it 'falls back to the stock redirect when the blob of a processed variant is on a non-Disk service' do
      variant.processed
      path = variant_path
      remote_service = instance_double(ActiveStorage::Service, url: 'https://bucket.example.com/variant', exist?: true)
      allow_any_instance_of(ActiveStorage::Blob).to receive(:service).and_return(remote_service) # rubocop:disable RSpec/AnyInstance

      get path

      expect(response).to have_http_status(:found)
      expect(response.headers['Location']).to eq('https://bucket.example.com/variant')
    end
  end

  describe 'URLs that already exist elsewhere' do
    it 'keeps expiring disk URLs (download_url used by channel send paths) working with identical bytes' do
      ActiveStorage::Current.url_options = { host: 'www.example.com' }
      get blob.url

      expect(response).to have_http_status(:ok)
      expect(response.body.b).to eq(File.binread(file_path))
    end

    it 'resolves Attachment#file_url and thumb_url through the cached routes' do
      message = create(:message)
      attachment = message.attachments.new(account_id: message.account_id, file_type: :image)
      attachment.file.attach(io: File.open(file_path), filename: 'avatar.png', content_type: 'image/png')

      attachment.save!

      get URI(attachment.file_url).path
      expect(response).to have_http_status(:ok)
      expect(response.body.b).to eq(File.binread(file_path))

      get URI(attachment.thumb_url).path
      expect(response).to have_http_status(:ok)
    end
  end

  describe 'non-Disk services' do
    it 'keeps the stock redirect to the service URL' do
      path = blob_path
      remote_service = instance_double(ActiveStorage::Service, url: 'https://bucket.example.com/signed')
      allow_any_instance_of(ActiveStorage::Blob).to receive(:service).and_return(remote_service) # rubocop:disable RSpec/AnyInstance

      get path

      expect(response).to have_http_status(:found)
      expect(response.headers['Location']).to eq('https://bucket.example.com/signed')
      expect(response.headers['Cache-Control']).to eq('max-age=300, private')
    end
  end
end
