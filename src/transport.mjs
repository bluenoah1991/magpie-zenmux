import { getInferenceKey } from './authentication.mjs';
import { getModelCatalog } from './catalog.mjs';
import { imageGenerationResponse } from './images.mjs';
import { answerVideo, routeRequest, validateInferenceUrl } from './request-routing.mjs';

const STRIPPED_HEADERS = [
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'x-goog-api-key',
  'cookie',
  'content-length',
];

// videoFetch sends a request to ZenMux with the plan's key, as the
// inference loader does for a chat: no header but the key goes out.
function videoFetch(key) {
  return async (url, init) => {
    const headers = new Headers(init?.headers);
    for (const name of STRIPPED_HEADERS) headers.delete(name);
    headers.set('authorization', `Bearer ${key}`);
    return fetch(url, { ...init, headers, redirect: 'error' });
  };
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
      const video = await answerVideo(videoFetch(key), await getModelCatalog(), request, url);
      if (video) return video;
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
