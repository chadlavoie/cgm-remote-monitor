'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { MongoClient } = require('mongodb');
const createCaptures = require('../lib/server/meal-captures');
const createAnalysis = require('../lib/server/meal-analysis');
const createTreatments = require('../lib/server/treatments');

const env = { openRouterApiKey: 'test-only', openRouterModel: 'test/vision' };
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe('Meal analysis worker with MongoDB', function () {
  let client;
  let db;
  let ctx;
  let workers;

  before(async function () {
    const uri = process.env.MEAL_ANALYSIS_TEST_MONGODB_URI || process.env.CUSTOMCONNSTR_mongo;
    if (!uri) return this.skip();
    const parsed = new URL(uri);
    assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname), 'Use a local MongoDB test server');
    client = new MongoClient(uri, { serverSelectionTimeoutMS: 2000 });
    await client.connect();
  });

  beforeEach(function () {
    db = client.db('meal_analysis_' + randomUUID() + '_test');
    ctx = { store: db, mealCaptures: undefined };
    ctx.mealCaptures = createCaptures({}, ctx);
    ctx.treatments = createTreatments({ treatments_collection: 'treatments' }, ctx);
    workers = [];
  });

  afterEach(async function () {
    workers.forEach(worker => worker.stop());
    await db.dropDatabase();
  });

  after(async function () {
    if (client) await client.close();
  });

  function worker(classifyPhoto, options = env) {
    const service = createAnalysis(options, ctx, { classifyPhoto });
    workers.push(service);
    return service;
  }

  async function save(job) {
    const id = randomUUID();
    await ctx.mealCaptures.put(id, png, 'image/png', '142.5', undefined, job);
    return id;
  }

  async function waitForStatus(service, id, status) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const value = await service.get(id);
      if (value.runs[0]?.status === status) return value.runs;
      await delay(15);
    }
    assert.fail('Meal analysis did not reach ' + status);
  }

  it('passes the measured weight to both runs and keeps older labels when estimates are added', async function () {
    let respond;
    const response = new Promise(resolve => { respond = resolve; });
    let providerCalls = 0;
    const classifyPhoto = async function (original, settings) {
      providerCalls++;
      assert.deepEqual(original, { contentType: 'image/png', photo: png, foodWeightGrams: 142.5 });
      assert.equal(settings.apiKey, env.openRouterApiKey);
      return response;
    };
    const first = worker(classifyPhoto);
    const second = worker(classifyPhoto);
    const initial = first.initialJob();
    const id = await save(initial);
    first.start();
    second.start();

    const active = await waitForStatus(first, id, 'running');
    const [requestA, requestB] = await Promise.all([first.reanalyze(id), second.reanalyze(id)]);
    assert.deepEqual(active, requestA.runs);
    assert.deepEqual(requestA, requestB);
    assert.equal(active[0].id, initial.id);
    assert.equal(active[0].leaseToken, undefined);

    respond({ foods: ['apple'] });
    const original = await waitForStatus(first, id, 'succeeded');
    assert.equal(providerCalls, 1);
    assert.deepEqual(original[0].result, { foods: ['apple'] });
    assert.ok(original[0].finishedAt instanceof Date);
    first.stop();
    second.stop();

    const reanalysisModel = 'test/new-vision';
    const measuredEstimate = {
      foods: ['pear'],
      estimates: {
        items: [{ name: 'pear', portion: '1 medium pear', weightGrams: 142.5, carbsGrams: 21, fatGrams: 0.2 }],
        carbsGrams: 21,
        fatGrams: 0.2,
        foodWeightGrams: 142.5
      }
    };
    const next = worker(async (original, { model }) => {
      assert.equal(model, reanalysisModel);
      assert.deepEqual(original, { contentType: 'image/png', photo: png, foodWeightGrams: 142.5 });
      return measuredEstimate;
    }, { ...env, openRouterModel: reanalysisModel });
    const queued = await next.reanalyze(id);
    assert.equal(queued.runs[0].model, reanalysisModel);
    assert.notEqual(queued.runs[0].id, original[0].id);
    next.start();
    const history = await waitForStatus(next, id, 'succeeded');
    assert.deepEqual(history[0].result, measuredEstimate);
    assert.deepEqual(history[1], original[0]);
    assert.deepEqual(await ctx.mealCaptures.photo(id), { contentType: 'image/png', photo: png });
    assert.equal((await ctx.mealCaptures.get(id)).foodWeightGrams, 142.5);
  });

  it('recovers an expired first claim and retains a safe terminal failure without repeating the provider call', async function () {
    let calls = 0;
    const service = worker(async function () {
      calls++;
      const error = new Error('upstream response must not appear in history');
      error.code = 'provider-http-error';
      throw error;
    });
    const job = service.initialJob();
    job.status = 'running';
    job.availableAt = new Date(Date.now() - 1000);
    job.claims = 1;
    job.leaseToken = randomUUID();
    const id = await save(job);
    service.start();
    const [failed] = await waitForStatus(service, id, 'failed');
    assert.equal(failed.id, job.id);
    assert.equal(failed.error, 'OpenRouter could not complete the request.');
    assert.equal(failed.result, undefined);
    assert.equal(calls, 1);
    const stored = await ctx.mealCaptures.collection().findOne({ _id: id }, { projection: { analysisJob: 1 } });
    assert.equal(stored.analysisJob, undefined);
  });

  it('stops recovering an interrupted job after its second expired claim and leaves disabled jobs untouched', async function () {
    const blocked = async function () { assert.fail('No provider call was expected'); };
    const enabled = worker(blocked);
    const expired = enabled.initialJob();
    expired.status = 'running';
    expired.availableAt = new Date(Date.now() - 1000);
    expired.claims = 2;
    const id = await save(expired);

    const disabled = worker(blocked, {});
    disabled.start();
    assert.equal(disabled.initialJob(), undefined);
    const previous = await disabled.reanalyze(id);
    assert.equal(previous.enabled, false);
    assert.equal(previous.runs[0].status, 'running');

    enabled.start();
    const [failed] = await waitForStatus(enabled, id, 'failed');
    assert.equal(failed.id, expired.id);
    assert.match(failed.error, /interrupted/);
  });
});
