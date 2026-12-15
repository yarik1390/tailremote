import { localizeError, localizeUnexpectedResponse } from './i18n.js';

// Fetch may fail after dispatch, leaving the server free to finish the write.
export function isNetworkError(error) {
  return error instanceof TypeError || error.name === 'TimeoutError' || error.name === 'AbortError';
}

export async function api(path, method = 'GET', body, timeoutMs) {
  if (method === 'GET' && path === '/api/status' && body === undefined && window.__trInitialStatus) {
    const initial = window.__trInitialStatus;
    window.__trInitialStatus = null;
    return initial;
  }
  // Bound both the response and its body, including in browsers without
  // AbortSignal.timeout. Only requests with an explicit deadline are timed.
  const controller = timeoutMs ? new AbortController() : null;
  const timer = controller && setTimeout(() => controller.abort(), timeoutMs);
  let response, text;
  try {
    if (method === 'GET' && path === '/api/status' && body === undefined && window.__trStatusFetch) {
      const prefetched = window.__trStatusFetch;
      window.__trStatusFetch = null;
      response = await prefetched;
    } else {
      response = await fetch(path, {
        method,
        signal: controller?.signal,
        cache: 'no-store',
        headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    }
    text = await response.text();
  } catch (error) {
    // A denied request must not become retryable just because its error
    // description could not be read. Keep the known HTTP status.
    if (response && !response.ok) text = '';
    else if (controller?.signal.aborted) throw new DOMException('Request timed out', 'TimeoutError');
    else throw error;
  } finally {
    if (controller) clearTimeout(timer);
  }
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    const error = new Error(localizeUnexpectedResponse(response.status));
    error.status = response.status;
    throw error;
  }
  if (!response.ok) {
    const error = new Error(localizeError(data?.error, data?.code, response.status));
    error.status = response.status;
    error.code = data?.code;
    error.authRequired = Boolean(data?.authRequired);
    throw error;
  }
  return data;
}
