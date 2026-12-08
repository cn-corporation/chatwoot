/* eslint no-console: 0 */
/* global axios */
import ApiClient from '../ApiClient';

export const buildCreatePayload = ({
  message,
  isPrivate,
  contentAttributes,
  echoId,
  files,
  ccEmails = '',
  bccEmails = '',
  toEmails = '',
  templateParams,
}) => {
  let payload;
  if (files && files.length !== 0) {
    payload = new FormData();
    if (message) {
      payload.append('content', message);
    }
    files.forEach(file => {
      payload.append('attachments[]', file);
    });
    payload.append('private', isPrivate);
    payload.append('echo_id', echoId);
    payload.append('cc_emails', ccEmails);
    payload.append('bcc_emails', bccEmails);

    if (toEmails) {
      payload.append('to_emails', toEmails);
    }
    if (contentAttributes) {
      payload.append('content_attributes', JSON.stringify(contentAttributes));
    }
  } else {
    payload = {
      content: message,
      private: isPrivate,
      echo_id: echoId,
      content_attributes: contentAttributes,
      cc_emails: ccEmails,
      bcc_emails: bccEmails,
      to_emails: toEmails,
      template_params: templateParams,
    };
  }
  return payload;
};

class MessageApi extends ApiClient {
  constructor() {
    super('conversations', { accountScoped: true });
  }

  create(payload) {
    const conversationId = payload.conversationId ?? payload.conversation_id;
    const message = payload.message ?? payload.content;
    const isPrivate = payload.private;
    const contentAttributes =
      payload.contentAttributes ?? payload.content_attributes;
    const echoId = payload.echo_id;
    const files = payload.files;
    const ccEmails = payload.ccEmails ?? payload.cc_emails ?? '';
    const bccEmails = payload.bccEmails ?? payload.bcc_emails ?? '';
    const toEmails = payload.toEmails ?? payload.to_emails ?? '';
    const templateParams = payload.templateParams ?? payload.template_params;

    return axios({
      method: 'post',
      url: `${this.url}/${conversationId}/messages`,
      data: buildCreatePayload({
        message,
        isPrivate,
        contentAttributes,
        echoId,
        files,
        ccEmails,
        bccEmails,
        toEmails,
        templateParams,
      }),
    });
  }

  delete(conversationID, messageId) {
    return axios.delete(`${this.url}/${conversationID}/messages/${messageId}`);
  }

  update(conversationID, messageId, content) {
    return axios.patch(`${this.url}/${conversationID}/messages/${messageId}`, {
      content,
    });
  }

  retry(conversationID, messageId) {
    return axios.post(
      `${this.url}/${conversationID}/messages/${messageId}/retry`
    );
  }

  getPreviousMessages({ conversationId, after, before }) {
    const params = { before };
    if (after && Number(after) !== Number(before)) {
      params.after = after;
    }
    return axios.get(`${this.url}/${conversationId}/messages`, { params });
  }

  /**
   * Requests the latest page of a conversation in id order. `fresh` adds a
   * cache buster, so the short-lived response cache of the API client cannot
   * answer with a page from before a change.
   *
   * @param {number} conversationId
   * @param {Object} [options]
   * @param {boolean} [options.fresh]
   * @returns {Promise}
   */
  getLatestMessages(conversationId, { fresh = false } = {}) {
    const params = { sort_by_id: 1 };
    if (fresh) {
      params.cache_bust = Date.now();
    }
    return axios.get(`${this.url}/${conversationId}/messages`, { params });
  }
}

export default new MessageApi();
