import { API_BASE_URL, GEMINI_BASE_URL } from './constants.mjs';
import { isRecord } from './validation.mjs';

const VIDEO_PATH = '/videos';
const VIDEO_ID_PREFIX = 'zmx';

// nativeVideoAPIs are the ZenMux video APIs a model is served on, in the
// order they are preferred: the native protocol takes the vendor's own
// content array, the Vertex AI one Google's instances and parameters.
const NATIVE_API = 'videos';
const VERTEX_API = 'veo';

// supportedAPIs is which of ZenMux's video APIs model is served on, from
// the suitable_api its endpoints list.
export function videoAPIs(model) {
  const apis = model.supported_apis ?? [];
  const out = [];
  if (apis.includes(NATIVE_API)) out.push(NATIVE_API);
  if (apis.includes(VERTEX_API)) out.push(VERTEX_API);
  return out;
}

// videoModel is whether model gives video, on an API this plugin speaks.
export function isVideoModel(model) {
  return Array.isArray(model.output_modalities)
    && model.output_modalities.includes('video')
    && videoAPIs(model).length > 0;
}

function mediaItem(type, role, url) {
  return { type, role, [type]: { url } };
}

// sizeToRatio turns a WIDTHxHEIGHT size into the ratio ZenMux takes, the
// nearest of the ones a video model is made for; a ratio as it is.
function sizeToRatio(size) {
  if (typeof size !== 'string' || size === '') return undefined;
  if (!/^\d+x\d+$/u.test(size)) return size;
  const [width, height] = size.split('x').map(Number);
  if (!width || !height) return undefined;
  const known = {
    '16:9': 16 / 9,
    '9:16': 9 / 16,
    '1:1': 1,
    '4:3': 4 / 3,
    '3:4': 3 / 4,
    '21:9': 21 / 9,
  };
  let best;
  let bestOff = Infinity;
  const want = width / height;
  for (const [ratio, value] of Object.entries(known)) {
    const off = Math.abs(Math.log(want / value));
    if (off < bestOff) {
      best = ratio;
      bestOff = off;
    }
  }
  return best;
}

// sizeToResolution is the ZenMux resolution a WIDTHxHEIGHT size asks for:
// its shorter side, at 480p, 720p or 1080p.
function sizeToResolution(size) {
  if (typeof size !== 'string' || !/^\d+x\d+$/u.test(size)) return undefined;
  const [width, height] = size.split('x').map(Number);
  const shorter = Math.min(width, height);
  if (shorter >= 1080) return '1080p';
  if (shorter >= 720) return '720p';
  return '480p';
}

function secondsToDuration(seconds) {
  if (seconds === undefined || seconds === null || seconds === '') return undefined;
  const value = Number(seconds);
  return Number.isFinite(value) && value > 0 ? Math.round(value) : undefined;
}

// nativeBody is f as ZenMux's native videos API takes it.
function nativeBody(model, f) {
  const content = [];
  if (f.prompt) content.push({ type: 'text', text: f.prompt });
  if (f.input_reference) content.push(mediaItem('image_url', 'first_frame', f.input_reference));
  if (f.last_frame) content.push(mediaItem('image_url', 'last_frame', f.last_frame));
  for (const url of f.reference_images ?? []) {
    content.push(mediaItem('image_url', 'reference_image', url));
  }
  const body = { model, content };
  const resolution = f.resolution ?? sizeToResolution(f.size);
  if (resolution) body.resolution = resolution;
  const ratio = f.ratio ?? sizeToRatio(f.size);
  if (ratio) body.ratio = ratio;
  const duration = secondsToDuration(f.seconds);
  if (duration !== undefined) body.duration = duration;
  for (
    const key of [
      'seed',
      'generate_audio',
      'callback_url',
      'return_last_frame',
      'tools',
      'frames',
      'watermark',
    ]
  ) {
    if (f[key] !== undefined) body[key] = f[key];
  }
  return body;
}

// vertexBody is f as ZenMux's Vertex AI videos API takes it.
function vertexBody(model, f) {
  const instance = {};
  if (f.prompt) instance.prompt = f.prompt;
  if (f.input_reference) instance.image = { bytesBase64Encoded: f.input_reference };
  if (f.last_frame) instance.lastFrame = { bytesBase64Encoded: f.last_frame };
  const references = f.reference_images ?? [];
  if (references.length > 0) {
    instance.referenceImages = references.map((url) => ({
      image: { bytesBase64Encoded: url },
      referenceType: 'asset',
    }));
  }
  const parameters = {};
  const resolution = f.resolution ?? sizeToResolution(f.size);
  if (resolution) parameters.resolution = resolution;
  const ratio = f.ratio ?? sizeToRatio(f.size);
  if (ratio) parameters.aspectRatio = ratio;
  const duration = secondsToDuration(f.seconds);
  if (duration !== undefined) parameters.durationSeconds = duration;
  for (
    const [from, to] of [
      ['seed', 'seed'],
      ['generate_audio', 'generateAudio'],
      ['negative_prompt', 'negativePrompt'],
      ['enhance_prompt', 'enhancePrompt'],
      ['person_generation', 'personGeneration'],
      ['number_of_videos', 'sampleCount'],
      ['fps', 'fps'],
    ]
  ) {
    if (f[from] !== undefined) parameters[to] = f[from];
  }
  const body = { instances: [instance] };
  if (Object.keys(parameters).length > 0) body.parameters = parameters;
  return body;
}

// videoID is the id this plugin answers with for a video ZenMux is making
// on model with its own id. It carries model and api, so a poll, which has
// no body to name a model in, still knows both; base64url keeps it one
// path segment, whatever dots and slashes the vendor's own id holds.
function videoID(model, api, theirs) {
  return `${VIDEO_ID_PREFIX}-${base64urlEncode(JSON.stringify({ m: model, a: api, t: theirs }))}`;
}

function parseVideoID(id) {
  if (typeof id !== 'string' || !id.startsWith(`${VIDEO_ID_PREFIX}-`)) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(base64urlDecode(id.slice(VIDEO_ID_PREFIX.length + 1)));
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const { m: model, a: api, t: theirs } = parsed;
  if (typeof model !== 'string' || model === '') return undefined;
  if (typeof theirs !== 'string' || theirs === '') return undefined;
  if (api !== NATIVE_API && api !== VERTEX_API) return undefined;
  return { model, api, theirs };
}

function base64urlEncode(value) {
  return btoa(value).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
}

function base64urlDecode(value) {
  const padded = value.replaceAll('-', '+').replaceAll('_', '/');
  return atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
}

// submitURL is where a video on model is started at api.
function submitURL(model, api) {
  if (api === NATIVE_API) return `${API_BASE_URL}${VIDEO_PATH}`;
  const slash = model.indexOf('/');
  const publisher = model.slice(0, slash);
  const name = model.slice(slash + 1);
  return `${GEMINI_BASE_URL}/publishers/${publisher}/models/${name}:predictLongRunning`;
}

// pollURL is where api says how the video theirs is going.
function pollURL(model, api, theirs) {
  if (api === NATIVE_API) return `${API_BASE_URL}${VIDEO_PATH}/${theirs}`;
  const slash = model.indexOf('/');
  const publisher = model.slice(0, slash);
  const name = model.slice(slash + 1);
  return `${GEMINI_BASE_URL}/publishers/${publisher}/models/${name}:fetchPredictOperation`;
}

// statusOf maps ZenMux's own words for how a video goes to OpenAI's.
function statusOf(status) {
  switch (status) {
    case 'succeeded':
    case 'done':
      return 'completed';
    case 'running':
      return 'in_progress';
    case 'failed':
    case 'expired':
    case 'cancelled':
      return 'failed';
    default:
      return 'queued';
  }
}

function progressOf(status) {
  switch (status) {
    case 'succeeded':
    case 'done':
      return 100;
    case 'failed':
    case 'expired':
    case 'cancelled':
      return 0;
    default:
      return undefined;
  }
}

function errorOf(data) {
  const error = isRecord(data.error) ? data.error : undefined;
  if (!error) return undefined;
  const code = error.code === undefined || error.code === null ? '' : String(error.code);
  const message = typeof error.message === 'string' ? error.message : 'the video failed';
  return { code, message };
}

// videoObject is how a video ZenMux is making answers a poll, in OpenAI's
// shape, under this plugin's id for it.
function videoObject(id, model, theirs, data) {
  const status = typeof data.status === 'string' ? data.status : 'queued';
  const obj = {
    id,
    object: 'video',
    status: statusOf(status),
    model,
  };
  const progress = progressOf(status);
  if (progress !== undefined) obj.progress = progress;
  const error = errorOf(data);
  if (error) obj.error = error;
  return obj;
}

// videoURL is where a finished video's bytes are, from what api answered.
function videoURL(api, data) {
  if (api === NATIVE_API) {
    const content = isRecord(data.content) ? data.content : undefined;
    const url = content?.video_url;
    return typeof url === 'string' && url !== '' ? url : undefined;
  }
  const response = isRecord(data.response) ? data.response : undefined;
  const videos = Array.isArray(response?.videos) ? response.videos : [];
  for (const video of videos) {
    if (!isRecord(video)) continue;
    if (typeof video.gcsUri === 'string' && video.gcsUri !== '') return video.gcsUri;
    if (typeof video.bytesBase64Encoded === 'string' && video.bytesBase64Encoded !== '') {
      const type = typeof video.mimeType === 'string' ? video.mimeType : 'video/mp4';
      return `data:${type};base64,${video.bytesBase64Encoded}`;
    }
  }
  const generated = Array.isArray(response?.generatedVideos) ? response.generatedVideos : [];
  for (const video of generated) {
    if (!isRecord(video) || !isRecord(video.video)) continue;
    const url = video.video.uri ?? video.video.gcsUri;
    if (typeof url === 'string' && url !== '') return url;
  }
  return undefined;
}

function base64ToBytes(value) {
  const comma = value.indexOf(',');
  const data = comma === -1 ? value : value.slice(comma + 1);
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// videoHeaders is what a video's bytes are sent with.
function videoHeaders(type) {
  return { 'content-type': type };
}

// startVideo starts a video on model at its first API, and answers in
// OpenAI's shape with this plugin's id for it.
export async function startVideo(fetchKey, catalog, request) {
  const model = request.model;
  const entry = catalog.models.find((candidate) => candidate.id === model);
  if (!entry || !isVideoModel(entry)) {
    throw new Error(`${model} is not a video model ZenMux serves`);
  }
  const api = videoAPIs(entry)[0];
  const body = api === NATIVE_API ? nativeBody(model, request) : vertexBody(model, request);
  const response = await fetchKey(submitURL(model, api), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await readJSON(response);
  // the Vertex AI API names its operation in full
  // (publishers/<p>/models/<m>/operations/<id>), and is asked after by
  // that whole name
  const theirs = api === NATIVE_API ? data.id : data.name;
  if (typeof theirs !== 'string' || theirs === '') {
    throw new Error('ZenMux started no video: its answer named none');
  }
  const id = videoID(model, api, theirs);
  return videoObject(id, model, theirs, { ...data, status: data.status ?? 'queued' });
}

// pollVideo says how a video is going.
export async function pollVideo(fetchKey, id) {
  const parsed = parseVideoID(id);
  if (!parsed) throw new Error('this is not the id of a video this plugin is making');
  const response = await fetchKey(pollURL(parsed.model, parsed.api, parsed.theirs), {
    method: parsed.api === NATIVE_API ? 'GET' : 'POST',
    headers: parsed.api === NATIVE_API ? {} : { 'content-type': 'application/json' },
    ...(parsed.api === NATIVE_API
      ? {}
      : { body: JSON.stringify({ operationName: parsed.theirs }) }),
  });
  const data = await readJSON(response);
  if (parsed.api === VERTEX_API) {
    const done = data.done === true;
    const error = isRecord(data.error) ? data.error : undefined;
    return videoObject(id, parsed.model, parsed.theirs, {
      ...data,
      status: error ? 'failed' : (done ? 'succeeded' : 'running'),
      error: error
        ? { code: error.code ?? '', message: error.message ?? 'the video failed' }
        : undefined,
    });
  }
  return videoObject(id, parsed.model, parsed.theirs, data);
}

// videoContent is a finished video's bytes, fetched from where ZenMux
// keeps them; what ZenMux says when it has none is passed on.
export async function videoContent(fetchKey, id) {
  const parsed = parseVideoID(id);
  if (!parsed) throw new Error('this is not the id of a video this plugin is making');
  const state = await readJSON(
    await fetchKey(pollURL(parsed.model, parsed.api, parsed.theirs), {
      method: parsed.api === NATIVE_API ? 'GET' : 'POST',
      headers: parsed.api === NATIVE_API ? {} : { 'content-type': 'application/json' },
      ...(parsed.api === NATIVE_API
        ? {}
        : { body: JSON.stringify({ operationName: parsed.theirs }) }),
    }),
  );
  if (parsed.api === VERTEX_API && state.done !== true) {
    return { status: 409, body: JSON.stringify({ error: { message: 'the video is not ready' } }) };
  }
  if (parsed.api === NATIVE_API && statusOf(state.status) !== 'completed') {
    return {
      status: 409,
      body: JSON.stringify({ error: { message: `the video is not ready: it is ${state.status}` } }),
    };
  }
  const url = videoURL(parsed.api, state);
  if (!url) {
    return {
      status: 502,
      body: JSON.stringify({ error: { message: 'ZenMux made the video but gave no URL for it' } }),
    };
  }
  if (url.startsWith('data:')) {
    const type = url.slice(5, url.indexOf(';'));
    return { status: 200, headers: videoHeaders(type), bytes: base64ToBytes(url) };
  }
  const response = await fetch(url);
  if (!response.ok) {
    return {
      status: 502,
      body: JSON.stringify({
        error: { message: `the video could not be fetched: ${response.status}` },
      }),
    };
  }
  return {
    status: 200,
    headers: videoHeaders(response.headers.get('content-type') ?? 'video/mp4'),
    bytes: new Uint8Array(await response.arrayBuffer()),
  };
}

async function readJSON(response) {
  if (!response.ok) {
    const said = await response.text().catch(() => '');
    throw new Error(`ZenMux answered ${response.status}: ${said.slice(0, 500)}`);
  }
  const data = await response.json();
  if (!isRecord(data)) throw new Error("ZenMux's answer isn't a video's");
  return data;
}
