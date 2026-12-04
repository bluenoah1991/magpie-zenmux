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

// KEYED_PATHS are the ZenMux paths the plan's key may be sent to, and the
// methods each takes. Checked on the URL as it is about to be sent, so
// whatever a caller or a route put in one is known before the key goes.
const KEYED_PATHS = [
  ['POST', /^\/api\/v1\/videos$/u],
  ['GET', /^\/api\/v1\/videos\/[A-Za-z0-9._-]+$/u],
  ['POST', /^\/api\/v1\/systemone$/u],
  ['POST', /^\/api\/v1\/decisions$/u],
  ['POST', /^\/api\/v1\/chat\/completions$/u],
  ['POST', /^\/api\/v1\/responses$/u],
  ['POST', /^\/api\/anthropic\/v1\/messages$/u],
  ['POST', /^\/api\/v1\/images\/(?:generations|edits)$/u],
  [
    'POST',
    /^\/api\/vertex-ai\/v1\/publishers\/[^/]+\/models\/[^/:]+:(?:streamGenerateContent|generateContent|predict|predictLongRunning|fetchPredictOperation)$/u,
  ],
];

// keyedFetch sends a request to ZenMux with the plan's key, as the
// inference loader does for a chat: no header but the key goes out, and it
// stops when the caller stops. The address and method are checked as they
// are sent, not as they were asked for.
function keyedFetch(key, signal) {
  return async (url, init) => {
    const at = new URL(url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const allowed = at.protocol === 'https:' && at.host === 'zenmux.ai'
      && at.username === '' && at.password === ''
      && KEYED_PATHS.some(([how, path]) => how === method && path.test(at.pathname));
    if (!allowed) {
      throw new Error('Refusing to send a ZenMux API key to an unexpected endpoint');
    }
    const headers = new Headers(init?.headers);
    for (const name of STRIPPED_HEADERS) headers.delete(name);
    headers.set('authorization', `Bearer ${key}`);
    return fetch(at, { ...init, headers, redirect: 'error', signal });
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
      let catalog;
      try {
        catalog = starts ? await refreshCatalog(request.signal) : lastCatalog();
      } catch (error) {
        // the caller stopped waiting, or the directory could not be read
        // and none was read before: this plugin answers for itself, and
        // says so in its own words
        if (error?.name === 'AbortError' || error?.name === 'TimeoutError') throw error;
        return new Response(
          JSON.stringify({
            error: {
              message: `ZenMux's model directory is unavailable: ${error?.message ?? error}`,
            },
          }),
          { status: 503, headers: { 'content-type': 'application/json' } },
        );
      }
      request.signal.throwIfAborted();
      // the APIs magpie asks this plugin on that it answers itself: its
      // videos API, and System One for a decision model
      const own = await answerVideo(send, catalog, request, url)
        ?? (catalog ? await answerSystemOne(send, catalog, request, url) : undefined);
      if (own) return own;
      const route = await routeRequest(request, url);
      if (route.unavailable) {
        return new Response(
          JSON.stringify({ error: { message: route.unavailable } }),
          { status: 503, headers: { 'content-type': 'application/json' } },
        );
      }
      request = route.request;
      request.signal.throwIfAborted();
      // the routed request goes out through the same door, which checks
      // the address it is sent to and sends no header but the key
      const response = await send(request.url, {
        method: request.method,
        headers: request.headers,
        body: request.body,
        duplex: 'half',
        redirect: 'error',
      });
      return ['imagen', 'images'].includes(route.imageProtocol)
        ? imageGenerationResponse(response, route.stream, route.imageProtocol)
        : response;
    },
  };
}
