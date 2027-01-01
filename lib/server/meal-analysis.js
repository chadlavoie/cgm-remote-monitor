'use strict';

const { randomUUID } = require('node:crypto');
const { captureId } = require('./meal-captures');

const POLL_INTERVAL_MS = 5000;
// OpenRouter requests time out after 30 seconds. Leave room for a worker to
// fetch the original and commit the result before another worker can claim it.
const LEASE_MS = 90000;
const MAX_CLAIMS = 2;
const MAX_RUNS = 1000;
const AT_CAPACITY = 'analysisHistory.' + (MAX_RUNS - 1);
const ANALYSIS_PROJECTION = { analysisJob: 1, analysisHistory: 1 };
const FAILURE_MESSAGES = new Map([
  ['provider-timeout', 'OpenRouter timed out.'],
  ['provider-unavailable', 'OpenRouter could not be reached.'],
  ['provider-http-error', 'OpenRouter could not complete the request.'],
  ['invalid-provider-response', 'OpenRouter did not return valid meal estimates.'],
  ['provider-response-too-large', 'OpenRouter returned too much data.'],
  ['invalid-photo', 'The original photo could not be analyzed.'],
  ['missing-provider-config', 'OpenRouter analysis is not configured.']
]);

function publicRun(job) {
  const run = {
    id: job.id,
    status: job.status,
    model: job.model,
    requestedAt: job.requestedAt
  };
  for (const key of ['startedAt', 'finishedAt', 'result', 'error']) {
    if (job[key] !== undefined) run[key] = job[key];
  }
  return run;
}

function mealAnalysis(env, ctx, options = {}) {
  const apiKey = env.openRouterApiKey;
  const model = env.openRouterModel;
  const enabled = Boolean(apiKey && model);
  const classifyPhoto = options.classifyPhoto || require('./openrouter-meal-classifier');
  let timer;
  let working = false;

  function collection() {
    return ctx.mealCaptures.collection();
  }

  function initialJob() {
    if (!enabled) return undefined;
    const now = new Date();
    return {
      id: randomUUID(),
      status: 'queued',
      model,
      requestedAt: now,
      availableAt: now,
      claims: 0
    };
  }

  function history(capture) {
    const runs = capture.analysisHistory || [];
    return {
      enabled,
      runs: capture.analysisJob ? [publicRun(capture.analysisJob), ...runs] : runs
    };
  }

  async function get(id) {
    const capture = await collection().findOne({ _id: captureId(id) }, { projection: ANALYSIS_PROJECTION });
    return capture ? history(capture) : null;
  }

  async function reanalyze(id) {
    if (!enabled) return get(id);
    const key = captureId(id);
    const capture = await collection().findOneAndUpdate({
      _id: key,
      analysisJob: { $exists: false },
      [AT_CAPACITY]: { $exists: false }
    }, {
      $set: { analysisJob: initialJob() }
    }, { projection: ANALYSIS_PROJECTION, returnDocument: 'after' });
    if (capture) {
      wake();
      return history(capture);
    }

    // An active job can be returned to both callers if requests race. A read
    // also distinguishes a missing capture from one whose history is full.
    const existing = await get(key);
    if (existing && existing.runs.length >= MAX_RUNS &&
        !['queued', 'running'].includes(existing.runs[0].status)) {
      const error = new Error('This capture already has ' + MAX_RUNS + ' analysis runs.');
      error.status = 409;
      throw error;
    }
    if (existing) wake();
    return existing;
  }

  async function claim() {
    const now = new Date();
    return collection().findOneAndUpdate({
      'analysisJob.availableAt': { $lte: now }
    }, {
      $set: {
        'analysisJob.status': 'running',
        'analysisJob.startedAt': now,
        'analysisJob.availableAt': new Date(now.getTime() + LEASE_MS),
        'analysisJob.leaseToken': randomUUID()
      },
      $inc: { 'analysisJob.claims': 1 }
    }, {
      projection: { analysisJob: 1, foodWeightGrams: 1 },
      sort: { 'analysisJob.availableAt': 1 },
      returnDocument: 'after'
    });
  }

  async function finish(capture, outcome) {
    const job = capture.analysisJob;
    const run = publicRun({ ...job, ...outcome, finishedAt: new Date() });
    await collection().updateOne({
      _id: capture._id,
      'analysisJob.leaseToken': job.leaseToken
    }, {
      $unset: { analysisJob: '' },
      $push: { analysisHistory: { $each: [run], $position: 0 } }
    });
  }

  async function processCapture(capture) {
    const job = capture.analysisJob;
    if (job.claims > MAX_CLAIMS) {
      return finish(capture, { status: 'failed', error: 'Analysis was interrupted. Run analysis again to retry.' });
    }
    const original = await ctx.mealCaptures.photo(capture._id, job.leaseToken);
    if (!original) return; // Capture was deleted, or a newer worker owns the lease.
    if (job.availableAt.getTime() - Date.now() <= 30000) return; // Leave time for a fresh worker to claim it.

    let result;
    try {
      result = await classifyPhoto({ ...original, foodWeightGrams: capture.foodWeightGrams }, { apiKey, model: job.model });
    } catch (error) {
      // The adapter's response or error text can contain provider details.
      // Publish only known failure reasons, without copying exception text.
      return finish(capture, {
        status: 'failed',
        error: FAILURE_MESSAGES.get(error?.code) || 'Meal analysis failed.'
      });
    }
    return finish(capture, { status: 'succeeded', result });
  }

  async function work() {
    while (timer) {
      const capture = await claim();
      if (!capture) return;
      await processCapture(capture);
    }
  }

  function wake() {
    if (!timer || working) return;
    working = true;
    work().catch(function workerError() {
      console.error('Meal analysis worker could not access capture storage.');
    }).finally(function finishWork() {
      working = false;
    });
  }

  function start() {
    if (!enabled || timer) return;
    timer = setInterval(wake, POLL_INTERVAL_MS);
    timer.unref();
    wake();
  }

  function stop() {
    clearInterval(timer);
    timer = undefined;
  }

  return { enabled, initialJob, get, reanalyze, wake, start, stop };
}

module.exports = mealAnalysis;
