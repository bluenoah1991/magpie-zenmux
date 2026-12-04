import { API_BASE_URL, GEMINI_BASE_URL } from './constants.mjs';
import { isRecord } from './validation.mjs';

const VIDEO_PATH = '/videos';
const VIDEO_ID_PREFIX = 'zmx';
// Why a request is turned away before ZenMux is asked: each is a client's
// mistake to fix, so it is answered 400 rather than as a vendor failure.
const UNSUPPORTED_IMAGE =
  'the Vertex AI videos API takes an image as data: URL bytes, not an http(s) address: send the image inline';
const ONE_VIDEO_ONLY =
  'this plugin answers one video per request: number_of_videos must be 1 or left out';
const BAD_CONTENT =
  'content must be an array of text items and image_url, video_url or audio_url items with a url';
const BAD_TASK_ID = 'this is not the id of a video this plugin is making';

// ClientError is a request this plugin turns away before asking ZenMux:
// the caller's to fix, so it is answered 400.
export class ClientError extends Error {}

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

// NATIVE_MEDIA are the media items ZenMux's native content array takes:
// the type it is named by and the field its address is read from.
const NATIVE_MEDIA = {
  image_url: 'url',
  video_url: 'url',
  audio_url: 'url',
};

// nativeContent is the content array a caller sent as it is, where it is
// one ZenMux can take: a text item, and media items of a type it knows
// with an address. undefined for anything else, which is refused rather
// than sent on as a task made without it.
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

// nativeBody is f as ZenMux's native videos API takes it. A caller that
// sent a content array of its own is asking for exactly those items, so
// they go as they came and the shorthand fields beside them are left out
// rather than added to them.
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

// vertexImage is a picture as ZenMux's Vertex AI videos API takes one:
// the bytes of a data: URL on their own with the media type beside them,
// or a bare base64 string as its bytes. An http(s) address has no place
// there — the API takes no URI for an image — so it is refused rather than
// sent as one ZenMux can't read.
function vertexImage(source) {
  if (typeof source !== 'string' || source === '') return undefined;
  const data = /^data:([^;,]+);base64,(.+)$/su.exec(source);
  if (data) return { bytesBase64Encoded: data[2], mimeType: data[1] };
  if (/^https?:\/\//u.test(source)) throw new ClientError(UNSUPPORTED_IMAGE);
  if (/^[A-Za-z0-9+/]+=*$/u.test(source)) return { bytesBase64Encoded: source };
  return undefined;
}

// vertexBody is f as ZenMux's Vertex AI videos API takes it.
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

// videoID is the id this plugin answers with for a video ZenMux is making
// on model with its own id. It carries model and api, so a poll, which has
// no body to name a model in, still knows both. Magpie keeps it as the
// vendor's inside its own id and hands it back escaped for a URL path
// segment, so each of its three parts is escaped here and ";" tells them
// apart: encodeURIComponent escapes ";" wherever the vendor's id has one.
const VIDEO_ID_SEPARATOR = ';';

export function videoID(model, api, theirs) {
  return `${VIDEO_ID_PREFIX}-${
    [model, api, theirs].map(encodeURIComponent).join(VIDEO_ID_SEPARATOR)
  }`;
}

// parseVideoID reads an id this plugin wrote, as it stands once the URL it
// came in has been unescaped. Both encodings are read: the one written
// now, and the base64url one written before it, which tasks still being
// made were started with.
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

// submitURL is where a video on model is started at api.
function submitURL(model, api) {
  if (api === NATIVE_API) return `${API_BASE_URL}${VIDEO_PATH}`;
  const slash = model.indexOf('/');
  const publisher = model.slice(0, slash);
  const name = model.slice(slash + 1);
  return `${GEMINI_BASE_URL}/publishers/${publisher}/models/${name}:predictLongRunning`;
}

// videoURLs are the addresses a video's own API is asked at, and nothing
// else: a task id is the caller's, so the model and the vendor's id in it
// are checked before a key is sent anywhere with them. The vendor's id
// goes in a path segment or a JSON body, never in the host or the path.
function videoURLs(parsed) {
  const model = parsed.model;
  if (!/^[^\s/?#]+\/[^\s/?#]+$/u.test(model)) return undefined;
  if (parsed.api === NATIVE_API) {
    if (!/^[A-Za-z0-9._-]+$/u.test(parsed.theirs)) return undefined;
    return {
      poll: `${API_BASE_URL}${VIDEO_PATH}/${parsed.theirs}`,
      method: 'GET',
    };
  }
  // the operation name ZenMux answers with:
  // publishers/<publisher>/models/<name>/operations/<id>, which must be
  // the operation of the model the id names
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

// videoURLs are where a finished video's bytes are, from what api
// answered: the first one it has.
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

// videoURL is where a finished video's bytes are, from what api answered.
function videoURL(api, data) {
  return videoURLsOf(api, data)[0];
}

// filteredReasons are why ZenMux's Vertex AI API produced no video: it
// says how many it filtered and why, with the video list empty.
function filteredReasons(data) {
  const response = isRecord(data.response) ? data.response : undefined;
  if (!response) return [];
  const reasons = Array.isArray(response.raiMediaFilteredReasons)
    ? response.raiMediaFilteredReasons.filter((reason) => typeof reason === 'string')
    : [];
  const count = Number(response.raiMediaFilteredCount);
  return Number.isFinite(count) && count > 0 ? reasons : [];
}

// vertexState is how a Vertex AI operation is going, in this plugin's
// words: finished only once it holds a video to send, so a task whose
// videos were all filtered reads as failed, as its download does.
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

// videoHeaders is what a video's bytes are sent with.
function videoHeaders(type) {
  return { 'content-type': type };
}

// startVideo starts a video on model at its first API, and answers in
// OpenAI's shape with this plugin's id for it.
export async function startVideo(fetchKey, catalog, request, signal) {
  const model = request.model;
  const entry = catalog.models.find((candidate) => candidate.id === model);
  if (!entry || !isVideoModel(entry)) {
    throw new Error(`${model} is not a video model ZenMux serves`);
  }
  // one task is one video here, and only the first of several would be
  // reachable: more than one is refused before ZenMux is asked, so none is
  // made and billed for a request that can't deliver it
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
  // the Vertex AI API names its operation in full
  // (publishers/<p>/models/<m>/operations/<id>), and is asked after by
  // that whole name
  const theirs = api === NATIVE_API ? data.id : data.name;
  if (typeof theirs !== 'string' || theirs === '') {
    throw new Error('ZenMux started no video: its answer named none');
  }
  return started(videoID(model, api, theirs), model, theirs, data, signal);
}

// servedModel is the model ZenMux says it is making the video with, when
// it says: what magpie checks a gateway key's model list against, so the
// id's own word for the model is never what is trusted. The native API
// names it in "model"; the Vertex AI one only names the operation, whose
// path carries the publisher and the model. undefined where ZenMux says
// nothing, or names one the id didn't.
function servedModel(parsed, data) {
  let said = typeof data.model === 'string' ? data.model : '';
  if (said === '' && typeof data.name === 'string') {
    const [, publisher, name] =
      /^publishers\/([^/]+)\/models\/([^/]+)\/operations\//u.exec(data.name) ?? [];
    if (publisher && name) said = `${publisher}/${name}`;
  }
  return said !== '' && said === parsed.model ? said : undefined;
}

// askAfter asks ZenMux how the video a task id names is going, at the one
// address that id is allowed to be asked at, and which model ZenMux says
// it is making.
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

// pollVideo says how a video is going.
export async function pollVideo(fetchKey, id, signal) {
  const { parsed, state } = await askAfter(fetchKey, id, signal);
  return videoObject(id, parsed.model, parsed.theirs, state);
}

// videoContent is a finished video's bytes, fetched from where ZenMux
// keeps them; what ZenMux says when it has none is passed on.
export async function videoContent(fetchKey, id, signal) {
  const { parsed, state } = await askAfter(fetchKey, id, signal);
  // the same word for how the video is going as the poll gives, so a task
  // that is not finished, or made no video, reads the same either way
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
  // the video's bytes are fetched without the plan's key, from where
  // ZenMux said they are: an http(s) address it gave, never another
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

// UpstreamError is what ZenMux answered a video request with when it
// wouldn't: its status and body, and the wait it asked for, which magpie
// reads to hold off before asking after the video again.
export class UpstreamError extends Error {
  constructor(status, body, retryAfter) {
    super(`ZenMux answered ${status}: ${body.slice(0, 500)}`);
    this.status = status;
    this.body = body;
    this.retryAfter = retryAfter;
  }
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

// started is what startVideo answers once a task ZenMux took on has its
// id: a caller who went away in the meantime is told so, and the task goes
// on being made, to be asked after by its id.
export function started(id, model, theirs, data, signal) {
  signal?.throwIfAborted();
  return videoObject(id, model, theirs, { ...data, status: data.status ?? 'queued' });
}
