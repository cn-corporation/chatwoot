/* global axios */
import ApiClient from './ApiClient';

class ClientSummaryAPI extends ApiClient {
  constructor() {
    super('conversations', { accountScoped: true });
  }

  get(conversationId) {
    return axios.get(`${this.url}/${conversationId}/client_summary`);
  }
}

export default new ClientSummaryAPI();
