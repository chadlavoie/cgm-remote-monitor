'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const express = require('express');
const request = require('supertest');
const api = require('../lib/api');
const boot = require('../lib/server/bootevent');
const createEnv = require('../lib/server/env');
const createMealAnalysis = require('../lib/server/meal-analysis');

const route = '/api/v1/meal-captures';
const apiSecret = 'this is my long pass phrase';
const secretHash = 'b723e97aa97846eb92d5264f084b2823f57c4aa1';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO/aUB0AAAAASUVORK5CYII=', 'base64');
const capturedAt = '2026-12-30T13:40:00.000Z';

describe('Meal capture API', function () {
  this.timeout(15000);
  let app;
  let ctx;
  let env;
  let uploader;
  let viewer;
  const createdIds = [];

  function admin (req) {
    return req.set('api-secret', secretHash);
  }

  function upload (id) {
    return request(app).put(`${route}/${id}`).type('image/png');
  }

  function newId () {
    const id = randomUUID();
    createdIds.push(id);
    return id;
  }

  before(async function () {
    const previousSecret = process.env.API_SECRET;
    process.env.API_SECRET = apiSecret;
    try {
      env = createEnv();
    } finally {
      if (previousSecret === undefined) delete process.env.API_SECRET;
      else process.env.API_SECRET = previousSecret;
    }
    env.openRouterApiKey = '';
    env.openRouterModel = '';
    env.settings.authDefaultRoles = 'readable';
    env.settings.authFailDelay = 0;
    env.settings.enable = ['careportal', 'api'];
    ctx = await new Promise(resolve => boot(env, require('../lib/language')()).boot(resolve));
    app = express();
    app.use('/api/v1', api(env, ctx));

    const storage = ctx.authorization.storage;
    async function subject(role) {
      const name = 'meal-capture-test-' + randomUUID();
      await new Promise((resolve, reject) => {
        storage.createSubject({ name, roles: [role] }, err => err ? reject(err) : resolve());
      });
      return storage.subjects.find(item => item.name === name);
    }
    uploader = await subject('meal-capture-upload');
    viewer = await subject('meal-capture-view');
  });

  after(async function () {
    if (!app) return;
    for (const id of createdIds) {
      await admin(request(app).delete(`${route}/${id}`)).expect(res => {
        assert.ok([204, 404].includes(res.status));
      });
    }
    for (const subject of [uploader, viewer].filter(Boolean)) {
      await new Promise((resolve, reject) => {
        ctx.authorization.storage.removeSubject(subject._id, err => err ? reject(err) : resolve());
      });
    }
  });

  it('stores the original bytes and scale reading without creating a treatment', async function () {
    const treatments = ctx.store.collection(env.treatments_collection);
    const treatmentCount = await treatments.countDocuments();
    const id = newId();
    const expected = { id, capturedAt, contentType: 'image/png', size: png.length, foodWeightGrams: 142.25 };

    const saved = await upload(id)
      .set('api-secret', uploader.accessToken)
      .set('X-Food-Weight-Grams', '142.25')
      .set('X-Captured-At', '2026-12-30T08:40:00-05:00')
      .send(png)
      .expect(201);
    assert.deepEqual(saved.body, expected);
    assert.equal(await treatments.countDocuments(), treatmentCount);

    const metadata = await admin(request(app).get(`${route}/${id}`)).expect(200);
    assert.deepEqual(metadata.body, expected);
    const list = await admin(request(app).get(route)).expect(200);
    assert.deepEqual(list.body.find(record => record.id === id), expected);

    const photo = await admin(request(app).get(`${route}/${id}/photo`))
      .expect('Content-Type', /^image\/png/)
      .expect('Cache-Control', /no-store/)
      .expect('X-Content-Type-Options', 'nosniff')
      .expect(200);
    assert.deepEqual(photo.body, png);
  });

  it('reuses a capture on retry and keeps the first recording if the same ID changes', async function () {
    const id = newId();
    const first = await admin(upload(id)).send(png).expect(201);
    assert.equal(first.body.foodWeightGrams, undefined);
    assert.ok(Number.isFinite(Date.parse(first.body.capturedAt)));

    const retry = await admin(upload(id)).send(png).expect(200);
    assert.deepEqual(retry.body, first.body);
    await admin(upload(id)).set('X-Food-Weight-Grams', '2').send(png).expect(409);
    const saved = await admin(request(app).get(`${route}/${id}`)).expect(200);
    assert.deepEqual(saved.body, first.body);
  });

  it('requires authentication even on a public site and restricts deletion', async function () {
    const id = newId();
    await upload(id).send(png).expect(401);
    await upload(id)
      .set('api-secret', uploader.accessToken)
      .set('X-Meal-Treatment-Id', randomUUID())
      .send(png)
      .expect(401);
    await admin(upload(id)).send(png).expect(201);
    for (const path of [route, `${route}/${id}`, `${route}/${id}/photo`]) {
      await request(app).get(path).expect(401);
    }
    await request(app).get(`${route}/${id}/photo`)
      .set('api-secret', uploader.accessToken)
      .expect(401);
    await request(app).delete(`${route}/${id}`)
      .set('api-secret', uploader.accessToken)
      .expect(401);
    await admin(request(app).delete(`${route}/${id}`)).expect(204);
    await admin(request(app).get(`${route}/${id}/photo`)).expect(404);
  });

  it('keeps original captures usable with analysis disabled and protects analysis reads and writes', async function () {
    const id = newId();
    await admin(upload(id)).send(png).expect(201);
    const path = `${route}/${id}/analysis`;
    await request(app).get(path).expect(401);
    await request(app).get(path).set('api-secret', uploader.accessToken).expect(401);
    await request(app).post(path).set('api-secret', viewer.accessToken).expect(401);
    await request(app).get(path).set('api-secret', viewer.accessToken)
      .expect(200, { enabled: false, runs: [], canReanalyze: false });
    await admin(request(app).post(path)).expect(503);
    const original = await admin(request(app).get(`${route}/${id}/photo`)).expect(200);
    assert.deepEqual(original.body, png);
  });

  it('keeps unweighed estimates and re-analysis history independent of a linked treatment', async function () {
    const previous = ctx.mealAnalysis;
    const model = 'test/vision';
    const images = [];
    const firstEstimate = {
      foods: ['Apple'],
      estimates: {
        items: [{ name: 'Apple', portion: '1 medium apple', weightGrams: 180, carbsGrams: 25, fatGrams: 0 }],
        carbsGrams: 25,
        fatGrams: 0
      }
    };
    const secondEstimate = {
      foods: ['Green apple'],
      estimates: {
        items: [{ name: 'Green apple', portion: '1 small apple', weightGrams: 150, carbsGrams: 21, fatGrams: null }],
        carbsGrams: 21,
        fatGrams: null
      }
    };
    let allowFirst;
    const firstResult = new Promise(resolve => { allowFirst = resolve; });
    const analysis = createMealAnalysis({ openRouterApiKey: 'test-key', openRouterModel: model }, ctx, {
      async classifyPhoto(original, options) {
        images.push({ original, model: options.model });
        return images.length === 1 ? firstResult : secondEstimate;
      }
    });
    ctx.mealAnalysis = analysis;
    analysis.start();

    const id = newId();
    const path = `${route}/${id}/analysis`;
    const treatments = ctx.store.collection(env.treatments_collection);
    const treatment = {
      identifier: randomUUID(),
      eventType: 'Meal Bolus',
      mealCaptureId: id,
      created_at: capturedAt,
      carbs: 17,
      fat: 3,
      insulin: 1.2,
      srvModified: 1798638000000
    };
    async function completed(count) {
      for (let polls = 0; polls < 240; polls++) {
        const state = await admin(request(app).get(path)).expect(200);
        if (state.body.runs.length === count && state.body.runs[0].status === 'succeeded') return state.body;
        await delay(25);
      }
      assert.fail('Meal analysis did not complete');
    }

    try {
      const inserted = await treatments.insertOne(treatment);
      const savedTreatment = await treatments.findOne({ _id: inserted.insertedId });
      const treatmentCount = await treatments.countDocuments();
      await admin(upload(id)).send(png).expect(201);
      const pending = await admin(request(app).get(path)).expect(200);
      const firstId = pending.body.runs[0].id;
      assert.ok(['queued', 'running'].includes(pending.body.runs[0].status));
      assert.equal(pending.body.canReanalyze, true);
      await admin(upload(id)).send(png).expect(200);
      const active = await admin(request(app).post(path)).expect(202);
      assert.deepEqual(active.body.runs.map(run => run.id), [firstId]);
      allowFirst(firstEstimate);
      const first = await completed(1);
      assert.deepEqual(first.runs[0].result, firstEstimate);
      assert.equal(first.runs[0].model, model);

      const readOnly = await request(app).get(path).set('api-secret', viewer.accessToken).expect(200);
      assert.equal(readOnly.body.canReanalyze, false);
      await request(app).post(path).set('api-secret', viewer.accessToken).expect(401);

      const second = await admin(request(app).post(path)).expect(202);
      assert.notEqual(second.body.runs[0].id, firstId);
      const done = await completed(2);
      assert.deepEqual(done.runs[0].result, secondEstimate);
      assert.deepEqual(done.runs[1], first.runs[0]);
      assert.equal(images.length, 2);
      for (const image of images) {
        const { foodWeightGrams, ...original } = image.original;
        assert.equal(foodWeightGrams, undefined);
        assert.deepEqual(original, { photo: png, contentType: 'image/png' });
        assert.equal(image.model, model);
      }
      const original = await admin(request(app).get(`${route}/${id}/photo`)).expect(200);
      assert.deepEqual(original.body, png);
      assert.deepEqual(await treatments.findOne({ _id: inserted.insertedId }), savedTreatment);
      assert.equal(await treatments.countDocuments(), treatmentCount);
    } finally {
      allowFirst(firstEstimate);
      analysis.stop();
      ctx.mealAnalysis = previous;
      await treatments.deleteOne({ identifier: treatment.identifier });
    }
  });

  describe('automatic nutrition for linked photo treatments', function () {
    let previous;
    let analysis;
    let treatments;
    let treatmentNote;
    let classify;

    function estimate(carbsGrams, proteinGrams, fatGrams) {
      return {
        foods: ['Example food'],
        estimates: {
          items: [{ name: 'Example food', portion: '1 serving', weightGrams: 100, carbsGrams, proteinGrams, fatGrams }],
          carbsGrams,
          proteinGrams,
          fatGrams
        }
      };
    }

    beforeEach(function () {
      treatmentNote = 'photo nutrition regression ' + randomUUID();
      treatments = ctx.store.collection(env.treatments_collection);
      classify = async () => estimate(26, 11, 8);
      previous = ctx.mealAnalysis;
      analysis = createMealAnalysis({ openRouterApiKey: 'test-only', openRouterModel: 'test/vision' }, ctx, {
        classifyPhoto: (...args) => classify(...args)
      });
      ctx.mealAnalysis = analysis;
      analysis.start();
    });

    afterEach(async function () {
      analysis.stop();
      ctx.mealAnalysis = previous;
      await treatments.deleteMany({ notes: treatmentNote });
    });

    async function startCapture(identifier) {
      const id = newId();
      const uploadRequest = admin(upload(id));
      if (identifier) uploadRequest.set('X-Meal-Treatment-Id', identifier);
      await uploadRequest.send(png).expect(201);
      return id;
    }

    function submit(eventType, id, identifier, fields = {}) {
      return admin(request(app).post('/api/v1/treatments/')).send({
        eventType,
        identifier,
        mealCaptureId: id,
        notes: treatmentNote,
        ...fields
      }).expect(200);
    }

    async function until(check, message) {
      for (let polls = 0; polls < 280; polls++) {
        const ready = await check();
        if (ready) return ready;
        await delay(25);
      }
      assert.fail(message);
    }

    function completed(id, count = 1) {
      return until(async function () {
        const state = await admin(request(app).get(`${route}/${id}/analysis`)).expect(200);
        return state.body.runs.length === count && state.body.runs[0].status === 'succeeded' && state.body.runs[0];
      }, 'Meal analysis did not succeed');
    }

    function filled(identifier) {
      return until(async function () {
        const treatment = await treatments.findOne({ identifier });
        return treatment?.mealNutrition && treatment;
      }, 'Treatment did not receive its initial estimates');
    }

    it('fills only blank fields after submit, preserving an explicit zero and a concurrent edit', async function () {
      let complete;
      const pending = new Promise(resolve => { complete = resolve; });
      classify = () => pending;
      const identifier = randomUUID();
      const id = await startCapture(identifier);

      try {
        await submit('Meal Bolus', id, identifier, { carbs: 0, insulin: 1.2 });
        const submitted = await treatments.findOne({ identifier });
        assert.equal(submitted.carbs, 0);
        assert.equal(submitted.mealNutrition, undefined);
        await admin(request(app).put('/api/v1/treatments/'))
          .send({ ...submitted, fat: 4 })
          .expect(200);
        const edited = await treatments.findOne({ identifier });
        complete(estimate(26, 11, 8));

        const run = await completed(id);
        const updated = await filled(identifier);
        const { mealNutrition, protein, srvModified, ...unchanged } = updated;
        assert.deepEqual(mealNutrition, { analysisId: run.id, fields: ['protein'] });
        assert.equal(protein, 11);
        const { mealNutritionPending, srvModified: previousModified, ...previousFields } = edited;
        assert.equal(mealNutritionPending, true);
        assert.ok(srvModified > previousModified);
        assert.deepEqual(unchanged, previousFields);
      } finally {
        complete(estimate(26, 11, 8));
      }
    });

    it('deduplicates simultaneous posts and preserves an edit based on a pending snapshot', async function () {
      let complete;
      const pending = new Promise(resolve => { complete = resolve; });
      classify = () => pending;
      const identifier = randomUUID();
      const id = await startCapture(identifier);
      const submittedFields = { created_at: new Date().toISOString(), insulin: 1.2 };

      try {
        const [firstPost, secondPost] = await Promise.all([
          submit('Meal Bolus', id, identifier, submittedFields),
          submit('Meal Bolus', id, identifier, submittedFields)
        ]);
        const openedWhilePending = await treatments.findOne({ identifier });
        assert.equal(openedWhilePending.mealNutritionPending, true);
        assert.equal(firstPost.body[0]._id, openedWhilePending._id.toHexString());
        assert.equal(secondPost.body[0]._id, firstPost.body[0]._id);
        assert.equal(await treatments.countDocuments({ identifier }), 1);

        complete(estimate(26, 11, 8));
        const autoFilled = await filled(identifier);
        assert.equal(autoFilled.carbs, 26);
        assert.equal(autoFilled.protein, 11);
        assert.equal(autoFilled.fat, 8);

        await admin(request(app).put('/api/v1/treatments/'))
          .send({ ...openedWhilePending, fat: 4 })
          .expect(200);
        const edited = await treatments.findOne({ identifier });
        assert.equal(edited.carbs, autoFilled.carbs);
        assert.equal(edited.protein, autoFilled.protein);
        assert.equal(edited.fat, 4);
        assert.deepEqual(edited.mealNutrition, autoFilled.mealNutrition);
        assert.equal(edited.mealNutritionPending, undefined);
        assert.ok(edited.srvModified > autoFilled.srvModified);

        const retry = await submit('Meal Bolus', id, identifier, submittedFields);
        assert.equal(retry.body[0]._id, firstPost.body[0]._id);
        assert.deepEqual(await treatments.findOne({ identifier }), edited);
        assert.equal(await treatments.countDocuments({ identifier }), 1);
      } finally {
        complete(estimate(26, 11, 8));
      }
    });

    it('uses a completed initial run when the treatment links later and leaves its fields alone on re-analysis', async function () {
      classify = async () => estimate(26, 11, null);
      const identifier = randomUUID();
      const id = await startCapture(identifier);
      const run = await completed(id);
      assert.equal(await treatments.findOne({ identifier }), null);
      await request(app).post('/api/v1/treatments/')
        .set('api-secret', uploader.accessToken)
        .send({ eventType: 'Snack Bolus', mealCaptureId: id, identifier, notes: treatmentNote })
        .expect(401);
      assert.equal(await treatments.findOne({ identifier }), null);

      await submit('Snack Bolus', id, identifier);
      const first = await filled(identifier);
      assert.equal(first.carbs, 26);
      assert.equal(first.protein, 11);
      assert.equal(first.fat, undefined);
      assert.equal(first.mealNutrition.analysisId, run.id);
      assert.deepEqual(first.mealNutrition.fields.slice().sort(), ['carbs', 'protein']);

      classify = async () => estimate(40, 17, 9);
      await admin(request(app).post(`${route}/${id}/analysis`)).expect(202);
      const later = await completed(id, 2);
      assert.equal(later.result.estimates.fatGrams, 9);
      assert.deepEqual(await treatments.findOne({ identifier }), first);
      assert.equal(await treatments.countDocuments({ notes: treatmentNote }), 1);
    });

    it('leaves other identifiers, separately linked photos, notes and timed carbs alone', async function () {
      let complete;
      const pending = new Promise(resolve => { complete = resolve; });
      classify = () => pending;
      const captureIds = [];

      async function boundCapture(identifier) {
        const id = await startCapture(identifier);
        captureIds.push(id);
        return id;
      }

      try {
        const otherIdentifier = await boundCapture(randomUUID());
        await submit('Meal Bolus', otherIdentifier, randomUUID());

        const otherPhotoIdentifier = randomUUID();
        await boundCapture(otherPhotoIdentifier);
        await submit('Meal Bolus', await boundCapture(), otherPhotoIdentifier);

        const noteIdentifier = randomUUID();
        await submit('Note', await boundCapture(noteIdentifier), noteIdentifier);

        const timedIdentifier = randomUUID();
        await submit('Meal Bolus', await boundCapture(timedIdentifier), timedIdentifier, { carbs: 12, preBolus: 15 });
        const before = await treatments.find({ notes: treatmentNote }).sort({ _id: 1 }).toArray();
        assert.equal(before.length, 5);
        assert.equal(before.find(record => !record.identifier).carbs, 12);

        complete(estimate(26, 11, 8));
        await Promise.all(captureIds.map(id => completed(id)));
        assert.deepEqual(await treatments.find({ notes: treatmentNote }).sort({ _id: 1 }).toArray(), before);
      } finally {
        complete(estimate(26, 11, 8));
      }
    });
  });

  it('rejects invalid capture IDs, metadata, and non-raster uploads', async function () {
    const id = newId();
    await admin(upload('not-a-uuid')).send(png).expect(400);
    await admin(upload(id)).set('X-Food-Weight-Grams', '-142').send(png).expect(400);
    await admin(upload(id)).set('X-Meal-Treatment-Id', 'not-a-uuid').send(png).expect(400);
    await admin(upload(id)).set('X-Captured-At', '2026-12-30T13:40:00').send(png).expect(400);
    await admin(upload(id)).type('image/svg+xml').send('<svg xmlns="http://www.w3.org/2000/svg"/>').expect(415);
    await admin(upload(id)).send(Buffer.from('this is not a PNG')).expect(415);
    await admin(upload(id)).send(Buffer.alloc(8 * 1024 * 1024 + 1)).expect(413);
    await admin(request(app).get(`${route}/${id}`)).expect(404);
  });
});
