class Api::V1::Accounts::PresencesController < Api::V1::Accounts::BaseController
  def show
    render json: {
      users: OnlineStatusTracker.get_available_users(Current.account.id),
      presence_duration_s: OnlineStatusTracker::PRESENCE_DURATION.to_i
    }
  end

  # Marks the current user present exactly as RoomChannel#update_presence does, without broadcasting.
  def create
    OnlineStatusTracker.update_presence(Current.account.id, 'User', Current.user.id)
    head :no_content
  end
end
