import { findCatalogModel } from './catalog.mjs';
import { API_BASE_URL, GEMINI_BASE_URL, PROTOCOL_APIS } from './constants.mjs';
import { answerDecision, decisionAPI, isDecisionModel } from './decisions.mjs';
import { createImageGeneration, createImagePrediction } from './images.mjs';
import {
  ClientError,
  isVideoModel,
  pollVideo,
  startVideo,
  UpstreamError,
  videoContent,
} from './videos.mjs';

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
// The id may hold slashes, as magpie hands back the id this plugin
// answered with as it stands.
const VIDEOS_PATH = /^(?:\/api\/v1)?\/videos(?:\/.+?)?(?:\/content)?$/u;
// SYSTEM_ONE_PATH is where magpie asks a decision model its questions: the
// base it gave the provider, with /systemone after it.
const SYSTEM_ONE_PATH = /^(?:\/api\/v1)?\/systemone$/u;

export function getModelApi(model) {
  const outputs = model.output_modalities;
  // a model that draws or makes videos is asked through this plugin's own
  // APIs, on the protocol its other outputs go on: Gemini for a picture,
  // Chat Completions for a video. A model that also holds a conversation
  // keeps that protocol, so a Gemini Omni that answers both stays a chat
  // model while its video output goes to magpie's videos API.
  if (outputs.includes('image') && !outputs.includes('text')) {
    return getImageProtocol(model) ? { id: model.id, ...PROTOCOL_APIS.gemini } : undefined;
  }
  if (outputs.includes('video') && !outputs.includes('text')) {
    // a video model served on an API this plugin doesn't speak
    // (interactions) is left out, as a model on no protocol is.
    return isVideoModel(model) ? { id: model.id, ...PROTOCOL_APIS.chat } : undefined;
  }
  if (isDecisionModel(model)) {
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
// for when it starts one: undefined for any other request. The id is
// whatever follows /videos/, which may hold slashes: magpie hands the id
// this plugin answered with back as it stands in the path, escaped for a
// URL, and may escape it again on the way. It is unescaped until nothing
// is left to unescape, which is the id as it was written.
function videoRequest(url) {
  const match = /^(?:\/api\/v1)?\/videos(?:\/(.+?))?(\/content)?$/u.exec(url.pathname);
  if (!match) return undefined;
  let id = match[1];
  if (id !== undefined) {
    try {
      for (let escaped = id;;) {
        const once = decodeURIComponent(escaped);
        if (once === escaped) break;
        escaped = once;
        id = once;
      }
    } catch {
      id = undefined;
    }
  }
  return { id, hasId: match[1] !== undefined, content: match[2] !== undefined };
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
  // a question asked here may be asked of any model ZenMux answers
  // questions on, one that holds a conversation too (openai/gpt-6-luna);
  // which of them the model list marks as decision models is the list's
  // business, not this request's
  if (!model || decisionAPI(model) === undefined) {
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
    if (error?.name === 'AbortError' || error?.name === 'TimeoutError') throw error;
    return jsonAnswer(statusOfError(error), {
      error: { message: error?.message ?? String(error) },
    });
  }
}

// answerVideo answers a request at magpie's videos API: what ZenMux says
// of the video, in OpenAI's shape, or its bytes. What goes wrong is an
// answer too, as magpie reads a refusal from a plugin's fetch; a caller
// who went away is not answered at all. Asking after a video reads the
// model and the vendor's id out of the id itself, so it needs no model
// directory: catalog may be undefined for one.
export async function answerVideo(fetchKey, catalog, request, url) {
  const video = videoRequest(url);
  if (!video) return undefined;
  // a path under /videos/ whose id didn't read is this plugin's to answer,
  // not the vendor's: nothing else may be asked with the key
  if (video.hasId && video.id === undefined) {
    return jsonAnswer(400, {
      error: { message: 'this is not the id of a video this plugin is making' },
    });
  }
  try {
    return await answerOneVideo(fetchKey, catalog, request, video);
  } catch (error) {
    if (error?.name === 'AbortError' || error?.name === 'TimeoutError') throw error;
    if (error instanceof ClientError) {
      return jsonAnswer(400, { error: { message: error.message } });
    }
    if (error instanceof UpstreamError) {
      return new Response(error.body, {
        status: error.status,
        headers: {
          'content-type': 'application/json',
          ...(error.retryAfter ? { 'retry-after': error.retryAfter } : {}),
        },
      });
    }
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
    if (!catalog) {
      return jsonAnswer(503, { error: { message: "ZenMux's model directory is unavailable" } });
    }
    const started = await startVideo(fetchKey, catalog, { ...body, model }, request.signal);
    return jsonAnswer(200, started);
  }
  if (video.content) {
    const content = await videoContent(fetchKey, video.id, request.signal);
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
  return jsonAnswer(200, await pollVideo(fetchKey, video.id, request.signal));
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

// routeRequest turns a request at magpie's Gemini API into the ZenMux
// request it goes out as: the same call for a model that answers Gemini,
// and the Images or Imagen API for a model that draws. A model is only
// known from the directory, so one that can't be read leaves the request
// unable to be routed: it is refused rather than sent to an API the model
// may not serve.
export async function routeRequest(request, url) {
  const match = url.pathname.match(GEMINI_PATH);
  if (!match) return { request };
  const [, provider, name, operation] = match;
  let model;
  try {
    model = await findCatalogModel(`${provider}/${name}`, request.signal);
  } catch (error) {
    if (error?.name === 'AbortError' || error?.name === 'TimeoutError') throw error;
    return { unavailable: `ZenMux's model directory is unavailable: ${error?.message ?? error}` };
  }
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
