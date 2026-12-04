import { getInferenceKey } from './authentication.mjs';
import { lastCatalog, refreshCatalog } from './catalog.mjs';
import { imageGenerationResponse } from './images.mjs';
import {
  answerSystemOne,
  answerVideo,
  routeRequest,
  validateInferenceUrl,
} from './request-routing.mjs';

const STRIPPED_HEADERS = [
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'x-goog-api-key',
  'cookie',
  'content-length',
];

// keyedFetch sends a request to ZenMux with the plan's key, as the
// inference loader does for a chat: no header but the key goes out, and it
// stops when the caller stops.
function keyedFetch(key, signal) {
  return async (url, init) => {
    const headers = new Headers(init?.headers);
    for (const name of STRIPPED_HEADERS) headers.delete(name);
    headers.set('authorization', `Bearer ${key}`);
    return fetch(url, { ...init, headers, redirect: 'error', signal });
  };
}

// startsVideo is whether a request at url starts a video, which needs the
// directory as it is now to know what the model it names is served on.
function startsVideo(url) {
  return /^(?:\/api\/v1)?\/videos$/u.test(url.pathname);
}

// startsSystemOne is whether a request at url asks a decision model a
// question, which needs the directory as it is now.
function startsSystemOne(url) {
  return /^(?:\/api\/v1)?\/systemone$/u.test(url.pathname);
}

export async function createInferenceLoader(plan, getAuth) {
  getInferenceKey(await getAuth(), plan);
  return {
    apiKey: '',
    async fetch(input, init) {
      const url = validateInferenceUrl(input);
      let request = new Request(input instanceof Request ? input : url, init);
      request.signal.throwIfAborted();
      const key = getInferenceKey(await getAuth(), plan);
      const send = keyedFetch(key, request.signal);
      // a video it starts, or a question it asks a decision model, needs
      // the directory as it is now; a video it only asks after reads what
      // it needs out of the id, so a directory that is down stops neither
      // a chat nor a poll
      const starts = startsVideo(url) || startsSystemOne(url);
      const catalog = starts ? await refreshCatalog() : lastCatalog();
      request.signal.throwIfAborted();
      // the APIs magpie asks this plugin on that it answers itself: its
      // videos API, and System One for a decision model
      const own = await answerVideo(send, catalog, request, url)
        ?? (catalog ? await answerSystemOne(send, catalog, request, url) : undefined);
      if (own) return own;
      const route = await routeRequest(request, url);
      request = route.request;
      request.signal.throwIfAborted();
      const headers = new Headers(request.headers);
      for (const name of STRIPPED_HEADERS) headers.delete(name);
      headers.set('authorization', `Bearer ${key}`);
      const response = await fetch(new Request(request, { headers, redirect: 'error' }));
      return ['imagen', 'images'].includes(route.imageProtocol)
        ? imageGenerationResponse(response, route.stream, route.imageProtocol)
        : response;
    },
  };
}
