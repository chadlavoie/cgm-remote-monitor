'use strict';

const assert = require('node:assert/strict');
const classifyPhoto = require('../lib/server/openrouter-meal-classifier');

const photo = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
const capture = { photo, contentType: 'image/jpeg' };
const apiKey = 'dummy-openrouter-key';
const model = 'openai/gpt-4.1-mini';
const tortilla = { name: 'tortilla', portion: '2 medium shells', weightGrams: 90, carbsGrams: 40, proteinGrams: 5, fatGrams: 5 };
const broccoli = { name: 'broccoli', portion: '3 florets', weightGrams: 50, carbsGrams: 4, proteinGrams: 1.5, fatGrams: 0 };

function reply(content, finishReason = 'stop') {
  return Response.json({ choices: [{ finish_reason: finishReason, message: { content } }] });
}

function classify(fetch, timeoutMs) {
  return classifyPhoto(capture, { apiKey, model, fetch, timeoutMs });
}

describe('OpenRouter meal photo estimates', function () {
  it('sends the original photo and entered weight to the configured model and totals the estimated macros', async function () {
    let sent;
    const result = await classifyPhoto({ ...capture, foodWeightGrams: 250, notes: 'private note' }, {
      apiKey,
      model,
      fetch: async function (url, request) {
        sent = { url, request };
        return reply(JSON.stringify({ items: [tortilla, broccoli] }));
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
    assert.match(content[0].text, /measured total food weight is 250 g/);
    assert.match(content[0].text, /carbsGrams/);
    assert.match(content[0].text, /proteinGrams/);
    assert.deepEqual(content[1], { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + photo.toString('base64') } });
    assert.doesNotMatch(request.body, /private note|dummy-openrouter-key/);
    assert.deepEqual(result, {
      foods: ['tortilla', 'broccoli'],
      estimates: { items: [tortilla, broccoli], carbsGrams: 44, proteinGrams: 6.5, fatGrams: 5, foodWeightGrams: 250 }
    });
  });

  it('estimates from the photo alone when weight is absent or zero and preserves unknown macros', async function () {
    const items = [tortilla, { ...broccoli, weightGrams: null, carbsGrams: null, proteinGrams: null }];
    for (const foodWeightGrams of [undefined, 0]) {
      const result = await classifyPhoto({ ...capture, foodWeightGrams }, {
        apiKey,
        model,
        fetch: async function (_url, request) {
          const prompt = JSON.parse(request.body).messages[0].content[0].text;
          assert.match(prompt, /No scale weight was supplied/);
          return reply(JSON.stringify({ items }));
        }
      });
      assert.deepEqual(result, {
        foods: ['tortilla', 'broccoli'],
        estimates: { items, carbsGrams: null, proteinGrams: null, fatGrams: 5 }
      });
    }
  });

  it('accepts a single fenced JSON object and reports no clear foods as an empty array', async function () {
    assert.deepEqual(await classify(async () => reply('```json\n{"items":[]}\n```')), { foods: [] });
  });

  it('refuses extra fields, prose, invalid portions or grams, and truncated output', async function () {
    const invalid = [
      '{"items":[],"carbs":15}',
      'Answer: {"items":[]}',
      '{"items":[null]}',
      JSON.stringify({ items: Array(9).fill(tortilla) }),
      ...[
        { name: '<tortilla>' },
        { portion: 'x'.repeat(161) },
        { carbsGrams: '40' },
        { proteinGrams: undefined },
        { proteinGrams: -1 },
        { fatGrams: -1 },
        { weightGrams: undefined },
        { weightGrams: 1e99 },
        { extra: 'field' }
      ].map(override => JSON.stringify({ items: [{ ...tortilla, ...override }] }))
    ];
    for (const content of invalid) {
      await assert.rejects(classify(async () => reply(content)), { code: 'invalid-provider-response' });
    }
    await assert.rejects(classify(async () => reply('{"items":[]}', 'length')), { code: 'invalid-provider-response' });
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
