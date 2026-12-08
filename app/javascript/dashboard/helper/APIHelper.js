import Auth from '../api/auth';

const REQUEST_TIMEOUT_MS = 20000;
const CACHE_DURATION_MS = 3000;

const pendingRequests = new Map();
const responseCache = new Map();

const getRequestKey = config => {
  const { method = 'get', url = '', params, data } = config;
  return JSON.stringify({ method: method.toLowerCase(), url, params, data });
};

const parseErrorCode = error => Promise.reject(error);

/**
 * Stores a response in the short-lived response cache and drops every entry
 * that can no longer be served, so the cache holds only the responses of the
 * last CACHE_DURATION_MS, however many distinct requests are made.
 *
 * @param {Map} cache - request key to { response, timestamp }
 * @param {string} key - request key
 * @param {Object} response
 * @param {number} [now] - ms
 */
export const cacheResponse = (cache, key, response, now = Date.now()) => {
  cache.forEach((entry, cachedKey) => {
    if (now - entry.timestamp >= CACHE_DURATION_MS) cache.delete(cachedKey);
  });
  cache.set(key, { response, timestamp: now });
};

export default axios => {
  const { apiHost = '' } = window.chatwootConfig || {};
  const wootApi = axios.create({ baseURL: `${apiHost}/` });

  if (Auth.hasAuthCookie()) {
    const {
      'access-token': accessToken,
      'token-type': tokenType,
      client,
      expiry,
      uid,
    } = Auth.getAuthData();
    Object.assign(wootApi.defaults.headers.common, {
      'access-token': accessToken,
      'token-type': tokenType,
      client,
      expiry,
      uid,
    });
  }

  wootApi.interceptors.request.use(config => {
    if (!config.signal) {
      const controller = new AbortController();
      const timeoutId = setTimeout(
        () => controller.abort(),
        REQUEST_TIMEOUT_MS
      );
      config.signal = controller.signal;
      config.timeoutId = timeoutId;
    }
    return config;
  });

  wootApi.interceptors.response.use(
    response => {
      if (response.config.timeoutId) {
        clearTimeout(response.config.timeoutId);
      }

      const { requestKey } = response.config;
      if (requestKey) {
        cacheResponse(responseCache, requestKey, response);
        pendingRequests.delete(requestKey);
      }

      return response;
    },
    error => {
      if (error.config?.timeoutId) {
        clearTimeout(error.config.timeoutId);
      }

      const { requestKey } = error.config || {};
      if (requestKey) {
        pendingRequests.delete(requestKey);
      }

      return parseErrorCode(error);
    }
  );

  const wrapWithDedup = (method, url, dataOrConfig, config) => {
    const hasData = ['post', 'put', 'patch'].includes(method);
    const finalConfig = hasData
      ? { ...(config || {}), method, url, data: dataOrConfig }
      : { ...(dataOrConfig || {}), method, url };

    const requestKey = getRequestKey(finalConfig);

    const pending = pendingRequests.get(requestKey);
    if (pending) {
      return pending;
    }

    const cached = responseCache.get(requestKey);
    if (cached && Date.now() - cached.timestamp < CACHE_DURATION_MS) {
      return Promise.resolve(cached.response);
    }

    finalConfig.requestKey = requestKey;

    const promise = wootApi.request(finalConfig).finally(() => {
      pendingRequests.delete(requestKey);
    });

    pendingRequests.set(requestKey, promise);
    return promise;
  };

  const originalGet = wootApi.get.bind(wootApi);
  const originalPost = wootApi.post.bind(wootApi);
  const originalPut = wootApi.put.bind(wootApi);
  const originalPatch = wootApi.patch.bind(wootApi);
  const originalDelete = wootApi.delete.bind(wootApi);

  wootApi.get = (url, config) => wrapWithDedup('get', url, config);
  wootApi.delete = (url, config) => wrapWithDedup('delete', url, config);
  wootApi.post = (url, data, config) =>
    wrapWithDedup('post', url, data, config);
  wootApi.put = (url, data, config) => wrapWithDedup('put', url, data, config);
  wootApi.patch = (url, data, config) =>
    wrapWithDedup('patch', url, data, config);

  wootApi.originalGet = originalGet;
  wootApi.originalPost = originalPost;
  wootApi.originalPut = originalPut;
  wootApi.originalPatch = originalPatch;
  wootApi.originalDelete = originalDelete;

  return wootApi;
};
