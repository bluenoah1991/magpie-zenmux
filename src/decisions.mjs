import { API_BASE_URL } from './constants.mjs';
import { isRecord } from './validation.mjs';

// ZenMux serves decision models on two APIs: TypeSafe's System One, which
// magpie asks a decision model on, and OpenAI's Decisions. Magpie asks in
// System One's shape whichever the model answers on, so a model on
// Decisions is translated the way magpie translates them
// (provider/decisions_wire.go).

const SYSTEM_ONE_FIELDS = ['model', 'state', 'questions', 'images'];
const DECISIONS_PATH = '/decisions';
const SYSTEM_ONE_PATH = '/systemone';

// decisionAPI is the API model answers decision questions on:
// 'systemone', 'decisions', or undefined where it answers none.
export function decisionAPI(model) {
  const apis = model.supported_apis ?? [];
  if (apis.includes('systemone')) return 'systemone';
  if (apis.includes('decisions')) return 'decisions';
  return undefined;
}

// isDecisionModel is whether model answers decision questions rather than
// holding a conversation: it gives decisions and no text, on an API this
// plugin speaks. One that gives both (openai/gpt-6-luna) stays a chat
// model: magpie hides a plugin's decision model from every agent.
export function isDecisionModel(model) {
  return Array.isArray(model.output_modalities)
    && model.output_modalities.includes('decisions')
    && !model.output_modalities.includes('text')
    && decisionAPI(model) !== undefined;
}

// orderedObject is a JSON object's keys in the order they were written,
// and their values as JSON.
function orderedObject(value) {
  if (!isRecord(value)) return undefined;
  return { keys: Object.keys(value), values: Object.values(value) };
}

// isJSONObjects is what Decisions' input_json takes: an object, or a list
// of objects.
function isJSONObjects(value) {
  if (isRecord(value)) return true;
  return Array.isArray(value) && value.length > 0 && value.every(isRecord);
}

// criteriaOf is a System One question's criteria: a list of names, or an
// object of names to descriptions, in order. A score's list may hold
// objects naming their level ("label", with a "description"), which is how
// a level is written when it is more than a name. The levels are kept as
// they were written, for the legend to echo.
function criteriaOf(criteria) {
  if (Array.isArray(criteria) && criteria.length > 0) {
    return {
      names: criteria.map((entry) => {
        if (isRecord(entry)) {
          const label = entry.label ?? entry.name ?? entry.value;
          return typeof label === 'string' ? label : JSON.stringify(entry);
        }
        return String(entry);
      }),
      descriptions: criteria.map((entry) => {
        if (isRecord(entry) && typeof entry.description === 'string') return entry.description;
        return '';
      }),
      written: criteria,
    };
  }
  const ordered = orderedObject(criteria);
  if (!ordered || ordered.keys.length === 0) return undefined;
  return {
    names: ordered.keys,
    descriptions: ordered.values.map((value) => {
      if (typeof value === 'string') return value;
      if (value === null) return '';
      return JSON.stringify(value);
    }),
    written: ordered.values,
  };
}

// asText is a question's instructions or criteria as OpenAI's Decisions
// API takes them: a string as it is, and anything System One accepts
// besides a string (an object or an array of what the question is to
// judge) as its JSON text, so nothing a caller wrote is left out.
function asText(value) {
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}

// noulInstructions is a noul question's instructions with what its
// criteria say of yes and no appended: OpenAI's Decisions API has no
// place for them, and a question sent without them is judged by its
// instructions alone.
function noulInstructions(question) {
  const instructions = asText(question.instructions ?? '');
  const criteria = question.criteria;
  if (!isRecord(criteria)) return instructions;
  const said = [];
  for (const [key, word] of [['true', 'Yes'], ['false', 'No']]) {
    if (criteria[key] === undefined || criteria[key] === null || criteria[key] === '') continue;
    said.push(`${word}: ${asText(criteria[key])}`);
  }
  return [instructions, ...said].filter((part) => part !== '').join('\n');
}

// asDecisions is a System One request as OpenAI's Decisions API asks it,
// its questions' names in order, and the levels each score question was
// asked with, in order: Decisions answers a score by level number, which
// System One names by its description.
function asDecisions(request) {
  for (const key of Object.keys(request)) {
    if (!SYSTEM_ONE_FIELDS.includes(key)) {
      throw new Error(
        `"${key}" has no counterpart in OpenAI's Decisions API, which the model answers`,
      );
    }
  }
  const images = Array.isArray(request.images) ? request.images : [];
  if (request.state === undefined || request.state === null) {
    throw new Error('a System One request with no state: Decisions asks its questions of an input');
  }
  const parts = [];
  let text;
  if (typeof request.state === 'string') {
    text = request.state;
    parts.push({ type: 'input_text', text });
  } else if (isJSONObjects(request.state)) {
    parts.push({ type: 'input_json', data: request.state });
  } else {
    parts.push({ type: 'input_text', text: JSON.stringify(request.state) });
  }
  for (const image of images) parts.push({ type: 'input_image', image_url: image });
  const input = images.length === 0 && text !== undefined && text !== ''
    ? text
    : [{ type: 'message', role: 'user', content: parts }];

  const ordered = orderedObject(request.questions);
  if (!ordered || ordered.keys.length === 0) {
    throw new Error('"questions" is an object of questions by name');
  }
  const levels = {};
  const questions = ordered.keys.map((name, i) => {
    const question = ordered.values[i];
    if (!isRecord(question)) throw new Error(`questions.${name} is not a question`);
    const out = { name, instructions: asText(question.instructions) };
    const options = question.criteria ?? question.choices;
    switch (question.type) {
      case 'noul':
      case 'boolean':
        out.type = 'predicate';
        out.instructions = noulInstructions(question);
        break;
      case 'choice': {
        const criteria = criteriaOf(options);
        if (!criteria) {
          throw new Error(
            `questions.${name}: its criteria are neither a list of names nor an object of them`,
          );
        }
        out.type = 'choice';
        out.choices = criteria.names.map((value, j) => {
          const choice = { value };
          if (criteria.descriptions[j]) choice.description = criteria.descriptions[j];
          return choice;
        });
        break;
      }
      case 'score': {
        const criteria = criteriaOf(options);
        if (!criteria) {
          throw new Error(
            `questions.${name}: its criteria are neither a list of names nor an object of them`,
          );
        }
        // the levels as they were written, for the legend to echo
        levels[name] = criteria.written;
        out.type = 'score';
        out.levels = criteria.names.map((label, j) => {
          const level = { label };
          if (criteria.descriptions[j]) level.description = criteria.descriptions[j];
          return level;
        });
        break;
      }
      default:
        throw new Error(
          `questions.${name} is a "${question.type}" question, which OpenAI's Decisions API has no counterpart for (it asks predicate, choice and score)`,
        );
    }
    return out;
  });
  return { request: { model: request.model, input, questions }, keys: ordered.keys, levels };
}

// asSystemOne is a Decisions answer as System One gives it: each answer
// under its question's name, a score's probabilities keyed by level number
// with its legend mapping each back to the description it was asked with,
// and its usage's input and output tokens.
function asSystemOne(answer, keys, levels) {
  if (!isRecord(answer) || !Array.isArray(answer.answers)) {
    throw new Error("ZenMux's answer is not a Decisions answer");
  }
  const text = (value) => (typeof value === 'string' ? value : JSON.stringify(value));
  const answers = {};
  answer.answers.forEach((one, i) => {
    if (!isRecord(one)) return;
    const name = typeof one.name === 'string' && one.name !== '' ? one.name : (keys[i] ?? '');
    switch (one.type) {
      case 'predicate':
        answers[name] = { type: 'noul', noul: one.probability };
        break;
      case 'choice': {
        const probabilities = {};
        for (const entry of one.probabilities ?? []) {
          if (isRecord(entry)) probabilities[text(entry.value)] = entry.probability;
        }
        answers[name] = {
          type: 'choice',
          choice: text(one.choice),
          confidence: one.confidence,
          probabilities,
        };
        break;
      }
      case 'score': {
        // Decisions answers a score by the number of each level it was
        // given; System One keys the probabilities by that number and
        // names the levels again in a legend, as they were asked with.
        const asked = levels[name] ?? [];
        const legend = {};
        asked.forEach((level, index) => {
          legend[String(index)] = level;
        });
        const probabilities = {};
        for (const entry of one.probabilities ?? []) {
          if (!isRecord(entry)) continue;
          const index = Number(entry.value);
          const key = Number.isInteger(index) && index >= 0
            ? String(index)
            : (typeof entry.label === 'string' ? entry.label : text(entry.value));
          probabilities[key] = entry.probability;
        }
        answers[name] = {
          type: 'score',
          score: one.score,
          confidence: one.confidence,
          legend,
          probabilities,
        };
        break;
      }
      default:
        answers[name] = { type: one.type };
    }
  });
  const usage = isRecord(answer.usage) ? answer.usage : {};
  return {
    model: answer.model,
    answers,
    usage: { input_tokens: usage.input_tokens ?? 0, output_tokens: usage.output_tokens ?? 0 },
  };
}

// answerDecision answers a System One request for model at the API it is
// served on. undefined when model answers no decision API.
export async function answerDecision(fetchKey, model, request) {
  const api = decisionAPI(model);
  if (api === undefined) return undefined;
  if (api === 'systemone') {
    const response = await fetchKey(`${API_BASE_URL}${SYSTEM_ONE_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
    });
    return { status: response.status, body: await response.text() };
  }
  let translated;
  try {
    translated = asDecisions(request);
  } catch (error) {
    return {
      status: 400,
      body: JSON.stringify({ error: { message: error?.message ?? String(error) } }),
    };
  }
  const response = await fetchKey(`${API_BASE_URL}${DECISIONS_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(translated.request),
  });
  const said = await response.text();
  if (!response.ok) return { status: response.status, body: said };
  let answer;
  try {
    answer = asSystemOne(JSON.parse(said), translated.keys, translated.levels);
  } catch (error) {
    return {
      status: 502,
      body: JSON.stringify({ error: { message: error?.message ?? String(error) } }),
    };
  }
  return { status: 200, body: JSON.stringify(answer) };
}
