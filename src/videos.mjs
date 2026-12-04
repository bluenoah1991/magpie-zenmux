import { API_BASE_URL, GEMINI_BASE_URL } from './constants.mjs';
import { isRecord } from './validation.mjs';

const VIDEO_PATH = '/videos';
const VIDEO_ID_PREFIX = 'zmx';
const VIDEO_ID_SEPARATOR = ';';
const UNSUPPORTED_IMAGE =
  'the Vertex AI videos API takes an image as data: URL bytes, not an http(s) address: send the image inline';
const ONE_VIDEO_ONLY =
  'this plugin answers one video per request: number_of_videos must be 1 or left out';
const BAD_CONTENT =
  'content must be an array of text items and image_url, video_url or audio_url items with a url';
const BAD_TASK_ID = 'this is not the id of a video this plugin is making';
const NATIVE_API = 'videos';
const VERTEX_API = 'veo';
const NATIVE_MEDIA = { image_url: 'url', video_url: 'url', audio_url: 'url' };

export class ClientError extends Error {}

export class UpstreamError extends Error {
  constructor(status, body, retryAfter) {
    super(`ZenMux answered ${status}: ${body.slice(0, 500)}`);
    this.status = status;
    this.body = body;
    this.retryAfter = retryAfter;
  }
}

export function videoAPIs(model) {
  const apis = model.supported_apis ?? [];
  const out = [];
  if (apis.includes(NATIVE_API)) out.push(NATIVE_API);
  if (apis.includes(VERTEX_API)) out.push(VERTEX_API);
  return out;
}

export function isVideoModel(model) {
  return Array.isArray(model.output_modalities)
    && model.output_modalities.includes('video')
    && videoAPIs(model).length > 0;
}

function mediaItem(type, role, url) {
  return { type, role, [type]: { url } };
}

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

function nativeContent(content) {
  if (!Array.isArray(content)) return undefined;
  const out = [];
  for (const item of content) {
    if (!isRecord(item)) return undefined;
    if (item.type === 'text') {
      if (typeof item.text !== 'string' || item.text === '') return undefined;
      out.push({ type: 'text', text: item.text });
      continue;
    }
    const field = NATIVE_MEDIA[item.type];
    if (!field) return undefined;
    const address = item[item.type];
    const url = isRecord(address) ? address[field] : undefined;
    if (typeof url !== 'string' || url === '') return undefined;
    const kept = { type: item.type, [item.type]: { url } };
    if (typeof item.role === 'string' && item.role !== '') kept.role = item.role;
    out.push(kept);
  }
  return out;
}

// a caller that sent a content array is asking for exactly those items, so
// the shorthand fields beside it are left out rather than added to them
function nativeBody(model, f) {
  const given = nativeContent(f.content);
  if (given === undefined && f.content !== undefined) throw new ClientError(BAD_CONTENT);
  const content = given ?? [];
  if (given === undefined) {
    if (f.prompt) content.push({ type: 'text', text: f.prompt });
    if (f.input_reference) {
      content.push(mediaItem('image_url', 'first_frame', f.input_reference));
    }
    if (f.last_frame) content.push(mediaItem('image_url', 'last_frame', f.last_frame));
    for (const url of f.reference_images ?? []) {
      content.push(mediaItem('image_url', 'reference_image', url));
    }
    for (
      const [field, type, role] of [
        ['reference_audio', 'audio_url', 'reference_audio'],
        ['reference_video', 'video_url', 'reference_video'],
      ]
    ) {
      const url = f[field];
      if (typeof url === 'string' && url !== '') content.push(mediaItem(type, role, url));
    }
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

// the Vertex AI API takes no URI for an image
function vertexImage(source) {
  if (typeof source !== 'string' || source === '') return undefined;
  const data = /^data:([^;,]+);base64,(.+)$/su.exec(source);
  if (data) return { bytesBase64Encoded: data[2], mimeType: data[1] };
  if (/^https?:\/\//u.test(source)) throw new ClientError(UNSUPPORTED_IMAGE);
  if (/^[A-Za-z0-9+/]+=*$/u.test(source)) return { bytesBase64Encoded: source };
  return undefined;
}

function vertexBody(model, f) {
  const instance = {};
  if (f.prompt) instance.prompt = f.prompt;
  const first = vertexImage(f.input_reference);
  if (first) instance.image = first;
  const last = vertexImage(f.last_frame);
  if (last) instance.lastFrame = last;
  const references = (f.reference_images ?? []).map(vertexImage).filter(Boolean);
  if (references.length > 0) {
    instance.referenceImages = references.map((image) => ({
      image,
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
      ['fps', 'fps'],
    ]
  ) {
    if (f[from] !== undefined) parameters[to] = f[from];
  }
  const body = { instances: [instance] };
  if (Object.keys(parameters).length > 0) body.parameters = parameters;
  return body;
}

// ";", which encodeURIComponent escapes wherever the vendor's id has one,
// tells the three parts apart in one path segment
export function videoID(model, api, theirs) {
  return `${VIDEO_ID_PREFIX}-${
    [model, api, theirs].map(encodeURIComponent).join(VIDEO_ID_SEPARATOR)
  }`;
}

// tasks started before the id changed carry the base64url encoding
function parseVideoID(id) {
  if (typeof id !== 'string' || !id.startsWith(`${VIDEO_ID_PREFIX}-`)) return undefined;
  const body = id.slice(VIDEO_ID_PREFIX.length + 1);
  if (body.includes(VIDEO_ID_SEPARATOR)) {
    const parts = body.split(VIDEO_ID_SEPARATOR);
    if (parts.length !== 3) return undefined;
    const [model, api, theirs] = parts;
    return validVideoID(model, api, theirs);
  }
  let written;
  try {
    written = JSON.parse(base64urlDecode(body));
  } catch {
    return undefined;
  }
  if (!isRecord(written)) return undefined;
  return validVideoID(written.m, written.a, written.t);
}

function validVideoID(model, api, theirs) {
  if (typeof model !== 'string' || model === '') return undefined;
  if (typeof theirs !== 'string' || theirs === '') return undefined;
  if (api !== NATIVE_API && api !== VERTEX_API) return undefined;
  return { model, api, theirs };
}

function base64urlDecode(value) {
  const padded = value.replaceAll('-', '+').replaceAll('_', '/');
  return atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
}

function submitURL(model, api) {
  if (api === NATIVE_API) return `${API_BASE_URL}${VIDEO_PATH}`;
  const slash = model.indexOf('/');
  const publisher = model.slice(0, slash);
  const name = model.slice(slash + 1);
  return `${GEMINI_BASE_URL}/publishers/${publisher}/models/${name}:predictLongRunning`;
}

// the only addresses a task id is asked at, built from what the id names
function videoURLs(parsed) {
  const model = parsed.model;
  if (!/^[^\s/?#]+\/[^\s/?#]+$/u.test(model)) return undefined;
  if (parsed.api === NATIVE_API) {
    if (!/^[A-Za-z0-9._-]+$/u.test(parsed.theirs)) return undefined;
    return { poll: `${API_BASE_URL}${VIDEO_PATH}/${parsed.theirs}`, method: 'GET' };
  }
  const publisher = model.slice(0, model.indexOf('/'));
  const name = model.slice(model.indexOf('/') + 1);
  const operation = `publishers/${publisher}/models/${name}/operations/`;
  const suffix = parsed.theirs.startsWith(operation)
    ? parsed.theirs.slice(operation.length)
    : undefined;
  if (!suffix || !/^[A-Za-z0-9._-]+$/u.test(suffix)) return undefined;
  return {
    poll: `${GEMINI_BASE_URL}/publishers/${publisher}/models/${name}:fetchPredictOperation`,
    method: 'POST',
    body: JSON.stringify({ operationName: parsed.theirs }),
  };
}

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

function videoObject(id, model, theirs, data) {
  const status = typeof data.status === 'string' ? data.status : 'queued';
  const obj = { id, object: 'video', status: statusOf(status), model };
  const progress = progressOf(status);
  if (progress !== undefined) obj.progress = progress;
  const error = errorOf(data);
  if (error) obj.error = error;
  return obj;
}

function videoURLsOf(api, data) {
  if (api === NATIVE_API) {
    const content = isRecord(data.content) ? data.content : undefined;
    const url = content?.video_url;
    return typeof url === 'string' && url !== '' ? [url] : [];
  }
  const response = isRecord(data.response) ? data.response : undefined;
  const out = [];
  for (const video of Array.isArray(response?.videos) ? response.videos : []) {
    if (!isRecord(video)) continue;
    if (typeof video.gcsUri === 'string' && video.gcsUri !== '') out.push(video.gcsUri);
    if (typeof video.bytesBase64Encoded === 'string' && video.bytesBase64Encoded !== '') {
      const type = typeof video.mimeType === 'string' ? video.mimeType : 'video/mp4';
      out.push(`data:${type};base64,${video.bytesBase64Encoded}`);
    }
  }
  for (const video of Array.isArray(response?.generatedVideos) ? response.generatedVideos : []) {
    if (!isRecord(video) || !isRecord(video.video)) continue;
    const url = video.video.uri ?? video.video.gcsUri;
    if (typeof url === 'string' && url !== '') out.push(url);
  }
  return out;
}

function videoURL(api, data) {
  return videoURLsOf(api, data)[0];
}

function filteredReasons(data) {
  const response = isRecord(data.response) ? data.response : undefined;
  if (!response) return [];
  const reasons = Array.isArray(response.raiMediaFilteredReasons)
    ? response.raiMediaFilteredReasons.filter((reason) => typeof reason === 'string')
    : [];
  const count = Number(response.raiMediaFilteredCount);
  return Number.isFinite(count) && count > 0 ? reasons : [];
}

function vertexState(data) {
  const error = isRecord(data.error) ? data.error : undefined;
  if (error) {
    return {
      ...data,
      status: 'failed',
      error: { code: error.code ?? '', message: error.message ?? 'the video failed' },
    };
  }
  if (data.done !== true) return { ...data, status: 'running' };
  if (videoURLsOf(VERTEX_API, data).length > 0) return { ...data, status: 'succeeded' };
  const reasons = filteredReasons(data);
  return {
    ...data,
    status: 'failed',
    error: {
      code: 'content_filtered',
      message: reasons.length > 0
        ? `ZenMux made no video: ${reasons.join('; ')}`
        : 'ZenMux made no video',
    },
  };
}

function base64ToBytes(value) {
  const comma = value.indexOf(',');
  const data = comma === -1 ? value : value.slice(comma + 1);
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function videoHeaders(type) {
  return { 'content-type': type };
}

export async function startVideo(fetchKey, catalog, request, signal) {
  const model = request.model;
  const entry = catalog.models.find((candidate) => candidate.id === model);
  if (!entry || !isVideoModel(entry)) {
    throw new Error(`${model} is not a video model ZenMux serves`);
  }
  const count = Number(request.number_of_videos ?? request.n ?? 1);
  if (!Number.isFinite(count) || count > 1) throw new ClientError(ONE_VIDEO_ONLY);
  const api = videoAPIs(entry)[0];
  const body = api === NATIVE_API ? nativeBody(model, request) : vertexBody(model, request);
  const response = await fetchKey(submitURL(model, api), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await readJSON(response);
  const theirs = api === NATIVE_API ? data.id : data.name;
  if (typeof theirs !== 'string' || theirs === '') {
    throw new Error('ZenMux started no video: its answer named none');
  }
  return started(videoID(model, api, theirs), model, theirs, data, signal);
}

// magpie checks a gateway key's model list against the model a task is
// answered with, so it is taken from what ZenMux says, never from the id
function servedModel(parsed, data) {
  let said = typeof data.model === 'string' ? data.model : '';
  if (said === '' && typeof data.name === 'string') {
    const [, publisher, name] =
      /^publishers\/([^/]+)\/models\/([^/]+)\/operations\//u.exec(data.name) ?? [];
    if (publisher && name) said = `${publisher}/${name}`;
  }
  return said !== '' && said === parsed.model ? said : undefined;
}

async function askAfter(fetchKey, id, signal) {
  const parsed = parseVideoID(id);
  if (!parsed) throw new ClientError(BAD_TASK_ID);
  const at = videoURLs(parsed);
  if (!at) throw new ClientError(BAD_TASK_ID);
  const response = await fetchKey(at.poll, {
    method: at.method,
    headers: at.body ? { 'content-type': 'application/json' } : {},
    ...(at.body ? { body: at.body } : {}),
  });
  const data = await readJSON(response);
  signal?.throwIfAborted();
  const model = servedModel(parsed, data);
  if (model === undefined) {
    throw new Error('ZenMux did not say this task is one this plugin started');
  }
  return {
    parsed: { ...parsed, model },
    state: parsed.api === VERTEX_API ? vertexState(data) : data,
  };
}

export async function pollVideo(fetchKey, id, signal) {
  const { parsed, state } = await askAfter(fetchKey, id, signal);
  return videoObject(id, parsed.model, parsed.theirs, state);
}

export async function videoContent(fetchKey, id, signal) {
  const { parsed, state } = await askAfter(fetchKey, id, signal);
  if (statusOf(state.status) !== 'completed') {
    const error = errorOf(state);
    return {
      status: 409,
      body: JSON.stringify({
        error: {
          message: error
            ? `the video failed: ${error.message}`
            : `the video is not ready: it is ${state.status}`,
        },
      }),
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
  if (!/^https?:\/\//u.test(url)) {
    return {
      status: 502,
      body: JSON.stringify({ error: { message: 'ZenMux gave no address for the video' } }),
    };
  }
  const response = await fetch(url, { signal, redirect: 'error' });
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
    throw new UpstreamError(response.status, said, response.headers.get('retry-after'));
  }
  const data = await response.json();
  if (!isRecord(data)) throw new Error("ZenMux's answer isn't a video's");
  return data;
}

export function started(id, model, theirs, data, signal) {
  signal?.throwIfAborted();
  return videoObject(id, model, theirs, { ...data, status: data.status ?? 'queued' });
}
