Rails.application.config.to_prepare do
  [ActiveStorage::Blobs::RedirectController, ActiveStorage::Representations::RedirectController].each do |controller|
    next if controller.ancestors.include?(CacheableDiskServing)

    controller.skip_forgery_protection
    controller.prepend(CacheableDiskServing)
  end
end
