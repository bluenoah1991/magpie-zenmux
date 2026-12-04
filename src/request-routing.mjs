import { findCatalogModel } from './catalog.mjs';
import { API_BASE_URL, GEMINI_BASE_URL, PROTOCOL_APIS } from './constants.mjs';
import { answerDecision, isDecisionModel } from './decisions.mjs';
import { createImageGeneration, createImagePrediction } from './images.mjs';
import { isVideoModel, pollVideo, startVideo, videoContent } from './videos.mjs';

const API_ORIGIN = new URL(API_BASE_URL).origin;
const INFERENCE_PATHS = new Set([
  '/api/v1/chat/completions',
  '/api/v1/responses',
  '/api/anthropic/v1/messages',
  '/api/v1/videos',
  '/api/v1/systemone',
]);
const GEMINI_PATH =
  /^\/api\/vertex-ai\/v1\/models\/([^/]+)\/([^/]+):(streamGenerateContent|generateContent)$/u;
// VIDEOS_PATH is magpie's OpenAI-shaped videos API under the plugin's base:
// POST /videos starts one, GET /videos/{id} says how it goes and
// GET /videos/{id}/content sends its bytes. The loader's base ends in /v1,
// so the path arrives without it; one that carries it is the same request.
const VIDEOS_PATH = /^(?:\/api\/v1)?\/videos(?:\/([^/]+)(\/content)?)?$/u;
// SYSTEM_ONE_PATH is where magpie asks a decision model its questions: the
// base it gave the provider, with /systemone after it.
const SYSTEM_ONE_PATH = /^(?:\/api\/v1)?\/systemone$/u;

export function getModelApi(model) {
  if (model.output_modalities.includes('image')) {
    return getImageProtocol(model) ? { id: model.id, ...PROTOCOL_APIS.gemini } : undefined;
  }
  if (model.output_modalities.includes('video')) {
    // a video model is asked at magpie's videos API, which this plugin
    // answers itself; one served on an API it doesn't speak (interactions)
    // is left out, as a model on no protocol is.
    return isVideoModel(model) ? { id: model.id, ...PROTOCOL_APIS.chat } : undefined;
  }
  if (isDecisionModel(model)) {
    // a decision model is asked at magpie's System One API, which this
    // plugin answers itself; one served on no decision API is left out.
    return { id: model.id, ...PROTOCOL_APIS.chat };
  }
  const id = model.id.toLowerCase();
  const minimaxVersion = /^minimax\/minimax-m(\d+)(?:[.-]|$)/u.exec(id);
  let protocol = 'chat';
  if (id.startsWith('google/gemini-')) {
    protocol = 'gemini';
  } else if (
    id.startsWith('anthropic/claude-')
    || (minimaxVersion && Number(minimaxVersion[1]) >= 3)
  ) {
    protocol = 'messages';
  } else if (/^openai\/(?:(?:gpt|chatgpt|codex|chat)-|o\d+(?:[.-]|$))/u.test(id)) {
    protocol = 'responses';
  }
  protocol = [protocol, 'chat', 'responses', 'messages', 'gemini'].find((candidate) =>
    model.supported_apis?.includes(candidate === 'chat' ? 'chat.completions' : candidate)
  );
  if (!protocol) return undefined;
  return { id: model.id, ...PROTOCOL_APIS[protocol] };
}

function getImageProtocol(model) {
  return ['gemini', 'images', 'imagen'].find((api) => model.supported_apis?.includes(api));
}

// videoRequest is a request at magpie's videos API, with the model it is
// for when it starts one: undefined for any other request.
function videoRequest(url) {
  const match = url.pathname.match(VIDEOS_PATH);
  if (!match) return undefined;
  return {
    id: match[1] ? decodeURIComponent(match[1]) : undefined,
    content: match[2] !== undefined,
  };
}

export function validateInferenceUrl(input) {
  let url;
  try {
    url = new URL(input instanceof Request ? input.url : input);
  } catch {
    throw new Error('Invalid ZenMux inference URL');
  }
  if (
    url.origin !== API_ORIGIN || url.username || url.password
    || (!INFERENCE_PATHS.has(url.pathname) && !GEMINI_PATH.test(url.pathname)
      && !VIDEOS_PATH.test(url.pathname) && !SYSTEM_ONE_PATH.test(url.pathname))
  ) {
    throw new Error('Refusing to send a ZenMux API key to an unexpected endpoint');
  }
  return url;
}

// answerSystemOne answers a question at magpie's System One API for the
// model it names, at the decision API ZenMux serves that model on.
// undefined for any other request.
export async function answerSystemOne(fetchKey, catalog, request, url) {
  if (!SYSTEM_ONE_PATH.test(url.pathname)) return undefined;
  if (request.method !== 'POST') {
    return jsonAnswer(405, { error: { message: 'method not allowed' } });
  }
  const body = await request.json();
  const model = catalog.models.find((candidate) => candidate.id === body?.model);
  if (!model || !isDecisionModel(model)) {
    return jsonAnswer(400, {
      error: { message: `${body?.model} is not a decision model ZenMux serves` },
    });
  }
  try {
    const answered = await answerDecision(fetchKey, model, body);
    return new Response(answered.body, {
      status: answered.status,
      headers: { 'content-type': 'application/json' },
    });
  } catch (error) {
    return jsonAnswer(statusOfError(error), {
      error: { message: error?.message ?? String(error) },
    });
  }
}

// answerVideo answers a request at magpie's videos API: what ZenMux says
// of the video, in OpenAI's shape, or its bytes. What goes wrong is an
// answer too, as magpie reads a refusal from a plugin's fetch.
export async function answerVideo(fetchKey, catalog, request, url) {
  const video = videoRequest(url);
  if (!video) return undefined;
  try {
    return await answerOneVideo(fetchKey, catalog, request, video);
  } catch (error) {
    return jsonAnswer(statusOfError(error), {
      error: { message: error?.message ?? String(error) },
    });
  }
}

async function answerOneVideo(fetchKey, catalog, request, video) {
  if (video.id === undefined) {
    if (request.method !== 'POST') {
      return jsonAnswer(405, { error: { message: 'method not allowed' } });
    }
    const body = await request.json();
    const model = typeof body?.model === 'string' ? body.model : '';
    const started = await startVideo(fetchKey, catalog, { ...body, model });
    return jsonAnswer(200, started);
  }
  if (video.content) {
    const content = await videoContent(fetchKey, video.id);
    if (content.bytes) {
      return new Response(content.bytes, { status: content.status, headers: content.headers });
    }
    return new Response(content.body, {
      status: content.status,
      headers: { 'content-type': 'application/json' },
    });
  }
  if (request.method !== 'GET') {
    return jsonAnswer(405, { error: { message: 'method not allowed' } });
  }
  return jsonAnswer(200, await pollVideo(fetchKey, video.id));
}

// statusOfError is the status a refusal is answered with: the one ZenMux
// gave, when it answered at all, else 502 for anything else.
function statusOfError(error) {
  const said = /^ZenMux answered (\d{3})/u.exec(error?.message ?? '');
  const status = said ? Number(said[1]) : 502;
  return status >= 400 && status <= 599 ? status : 502;
}

function jsonAnswer(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

export async function routeRequest(request, url) {
  const match = url.pathname.match(GEMINI_PATH);
  if (!match) return { request };
  const [, provider, name, operation] = match;
  const model = await findCatalogModel(`${provider}/${name}`);
  const image = model?.output_modalities?.includes('image');
  const imageProtocol = image ? getImageProtocol(model) : undefined;
  url = new URL(
    `${GEMINI_BASE_URL}/publishers/${provider}/models/${name}:${
      imageProtocol === 'imagen' ? 'predict' : operation
    }`,
  );
  const stream = operation === 'streamGenerateContent';
  if (stream && (!imageProtocol || imageProtocol === 'gemini')) url.searchParams.set('alt', 'sse');
  if (image) {
    let body = await request.json();
    if (imageProtocol === 'imagen') {
      body = createImagePrediction(body);
    } else if (imageProtocol === 'images') {
      body = createImageGeneration(body, model.id);
      url = new URL(`${API_BASE_URL}/images/${body.images ? 'edits' : 'generations'}`);
    } else {
      body.generationConfig ??= {};
      body.generationConfig.responseModalities ??= ['TEXT', 'IMAGE'];
    }
    request = new Request(request, { body: JSON.stringify(body) });
  }
  return { request: new Request(url, request), imageProtocol, stream };
}
