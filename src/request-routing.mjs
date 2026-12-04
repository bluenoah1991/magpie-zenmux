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
// the loader's base ends in /v1, so the path arrives without it, and the
// id may hold slashes: magpie hands it back as it stands in the path
const VIDEOS_PATH = /^(?:\/api\/v1)?\/videos(?:\/.+?)?(?:\/content)?$/u;
const SYSTEM_ONE_PATH = /^(?:\/api\/v1)?\/systemone$/u;

export function getModelApi(model) {
  const outputs = model.output_modalities;
  // a model that makes videos or draws is asked through this plugin's own
  // APIs, on the protocol its other outputs go on, so one that also holds a
  // conversation keeps that protocol
  if (outputs.includes('image') && !outputs.includes('text')) {
    return getImageProtocol(model) ? { id: model.id, ...PROTOCOL_APIS.gemini } : undefined;
  }
  if (outputs.includes('video') && !outputs.includes('text')) {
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

function videoRequest(url) {
  const match = /^(?:\/api\/v1)?\/videos(?:\/(.+?))?(\/content)?$/u.exec(url.pathname);
  if (!match) return undefined;
  let id = match[1];
  if (id !== undefined) {
    try {
      // magpie may escape the id once more on the way back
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

// a question may be asked of any model ZenMux answers questions on, one
// that holds a conversation too
export async function answerSystemOne(fetchKey, catalog, request, url) {
  if (!SYSTEM_ONE_PATH.test(url.pathname)) return undefined;
  if (request.method !== 'POST') {
    return jsonAnswer(405, { error: { message: 'method not allowed' } });
  }
  const body = await request.json();
  const model = catalog.models.find((candidate) => candidate.id === body?.model);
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

// asking after a video reads what it needs out of the id itself, so
// catalog may be undefined for one
export async function answerVideo(fetchKey, catalog, request, url) {
  const video = videoRequest(url);
  if (!video) return undefined;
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
