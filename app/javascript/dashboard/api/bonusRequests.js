/* global axios */
import ApiClient from './ApiClient';

class BonusRequestsAPI extends ApiClient {
  constructor() {
    super('conversations', { accountScoped: true });
  }

  get(conversationId) {
    return axios.get(`${this.url}/${conversationId}/bonus_requests`);
  }

  create(conversationId, { playerId, comment, requestKey }) {
    return axios.post(`${this.url}/${conversationId}/bonus_requests`, {
      player_id: playerId,
      comment,
      request_key: requestKey,
    });
  }
}

export default new BonusRequestsAPI();
