class Platform::Api::V1::AccountAgentsController < PlatformController
  before_action :set_resource
  before_action :validate_platform_app_permissible

  def index
    account_users = @resource.account_users.includes(:user).order(:user_id)
    response.headers['Cache-Control'] = 'no-store'
    render json: account_users.map { |account_user| agent_payload(account_user) }
  end

  private

  def set_resource
    @resource = Account.find(params[:account_id])
  end

  def agent_payload(account_user)
    user = account_user.user
    {
      id: user.id,
      name: user.name,
      display_name: user.display_name,
      email: user.email,
      role: account_user.role,
      super_admin: user.is_a?(SuperAdmin),
      availability: account_user.availability,
      custom_attributes: user.custom_attributes || {}
    }
  end
end
