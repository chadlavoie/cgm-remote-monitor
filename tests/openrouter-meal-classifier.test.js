'use strict';

const assert = require('node:assert/strict');
const classifyPhoto = require('../lib/server/openrouter-meal-classifier');

const photo = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
const capture = { photo, contentType: 'image/jpeg' };
const apiKey = 'dummy-openrouter-key';
const model = 'openai/gpt-4.1-mini';

function reply(content, finishReason = 'stop') {
  return Response.json({ choices: [{ finish_reason: finishReason, message: { content } }] });
}

function classify(fetch, timeoutMs) {
  return classifyPhoto(capture, { apiKey, model, fetch, timeoutMs });
}

describe('OpenRouter meal photo classification', function () {
  it('sends only structured instructions and the original photo bytes to the configured model', async function () {
    let sent;
    const result = await classifyPhoto({ ...capture, foodWeightGrams: 250, notes: 'private note' }, {
      apiKey,
      model,
      fetch: async function (url, request) {
        sent = { url, request };
        return reply('{"foods":["apple","rice"]}');
      }
    });
    const { url, request } = sent;
    assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions');
    assert.equal(request.method, 'POST');
    assert.equal(request.headers.Authorization, 'Bearer ' + apiKey);
    assert.equal(request.redirect, 'error');
    const payload = JSON.parse(request.body);
    assert.equal(payload.model, model);
    assert.equal(payload.stream, false);
    assert.ok(payload.max_tokens > 0);
    assert.deepEqual(Object.keys(payload).sort(), ['max_tokens', 'messages', 'model', 'stream']);
    const content = payload.messages[0].content;
    assert.equal(content.length, 2);
    assert.equal(content[0].type, 'text');
    assert.match(content[0].text, /food names/);
    assert.deepEqual(content[1], { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + photo.toString('base64') } });
    assert.doesNotMatch(request.body, /250|private note|dummy-openrouter-key/);
    assert.deepEqual(result, { foods: ['apple', 'rice'] });
  });

  it('accepts a single fenced JSON object and reports no clear foods as an empty array', async function () {
    assert.deepEqual(await classify(async () => reply('```json\n{"foods":[]}\n```')), { foods: [] });
  });

  it('refuses extra fields, prose, invalid labels and truncated output', async function () {
    const invalid = [
      '{"foods":["apple"],"carbs":15}',
      'Answer: {"foods":["apple"]}',
      '{"foods":[null]}',
      '{"foods":["<apple>"]}',
      JSON.stringify({ foods: ['x'.repeat(81)] }),
      JSON.stringify({ foods: Array(9).fill('apple') })
    ];
    for (const content of invalid) {
      await assert.rejects(classify(async () => reply(content)), { code: 'invalid-provider-response' });
    }
    await assert.rejects(classify(async () => reply('{"foods":["apple"]}', 'length')), { code: 'invalid-provider-response' });
  });

  it('bounds the response body', async function () {
    const body = 'x'.repeat(64 * 1024 + 1);
    await assert.rejects(classify(async () => new Response(body)), { code: 'provider-response-too-large' });
  });

  it('reports only safe information for HTTP and network errors', async function () {
    const echoedSecret = apiKey + ' ' + photo.toString('base64');
    await assert.rejects(classify(async () => new Response(echoedSecret, { status: 429 })), {
      code: 'provider-http-error', message: 'OpenRouter returned HTTP 429'
    });
    await assert.rejects(classify(async () => { throw new Error(echoedSecret); }), {
      code: 'provider-unavailable', message: 'Could not contact OpenRouter'
    });
  });

  it('aborts a request at the timeout', async function () {
    await assert.rejects(classify(async (_url, request) => {
      await new Promise((_resolve, reject) => {
        request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true });
      });
    }, 10), { code: 'provider-timeout' });
  });
});
