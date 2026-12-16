'use strict';

// A failed storage read reaches the API v1 read callbacks from a promise
// handler (lib/storage/run-with-callback.js). A callback that reads the null
// result there throws an unhandled rejection, which ends the process. These
// tests fail the read the same way and check the request is answered and the
// server keeps serving.

var request = require('supertest');
require('should');
var language = require('../lib/language')();
var runWithCallback = require('../lib/storage/run-with-callback');

describe('API v1 handling of storage failures', function () {
  this.timeout(15000);
  var self = this;
  var known = 'b723e97aa97846eb92d5264f084b2823f57c4aa1';

  before(function (done) {
    process.env.API_SECRET = 'this is my long pass phrase';
    self.env = require('../lib/server/env')();
    self.env.settings.authDefaultRoles = 'readable';
    self.env.settings.enable = ['careportal', 'api'];
    self.app = require('express')();
    self.app.enable('api');
    require('../lib/server/bootevent')(self.env, language).boot(function booted (ctx) {
      self.ctx = ctx;
      self.ctx.ddata = require('../lib/data/ddata')();
      self.app.use('/api', require('../lib/api/')(self.env, ctx));
      done();
    });
  });

  // Stands in for a storage call whose promise rejects, delivered the way the
  // storage modules deliver it.
  function failStorage () {
    var fn = Array.prototype.slice.call(arguments).find(function (arg) { return typeof arg === 'function'; });
    return runWithCallback(function () { throw new Error('storage unavailable at db.internal:27017'); }, fn);
  }

  function expectAnsweredAndAlive (path, done) {
    request(self.app)
      .get(path)
      .set('api-secret', known)
      .timeout(5000)
      .expect(500)
      .end(function (err, res) {
        if (err) return done(err);
        JSON.stringify(res.body).should.not.match(/db\.internal|27017|storage unavailable/);
        request(self.app)
          .get('/api/status.json')
          .timeout(5000)
          .expect(200)
          .end(done);
      });
  }

  describe('GET /api/v1/activity', function () {
    var original;
    before(function () { original = self.ctx.activity.list; self.ctx.activity.list = failStorage; });
    after(function () { self.ctx.activity.list = original; });

    it('answers 500 without the storage error text, and the server keeps serving', function (done) {
      expectAnsweredAndAlive('/api/activity/', done);
    });
  });

  describe('GET /api/v1/profile/current', function () {
    var original;
    before(function () { original = self.ctx.profile.last; self.ctx.profile.last = failStorage; });
    after(function () { self.ctx.profile.last = original; });

    it('answers 500 without the storage error text, and the server keeps serving', function (done) {
      expectAnsweredAndAlive('/api/profile/current', done);
    });
  });

  const recordId = '64ce59f77af7ef7df75a0ac1';
  [
    ['get', '/api/food/', 'food', 'list'],
    ['get', '/api/food/quickpicks', 'food', 'listquickpicks'],
    ['get', '/api/food/regular', 'food', 'listregular'],
    ['get', '/api/profile/', 'profile', 'list'],
    ['delete', '/api/activity/' + recordId, 'activity', 'remove'],
    ['delete', '/api/food/' + recordId, 'food', 'remove'],
    ['delete', '/api/profile/' + recordId, 'profile', 'remove'],
    ['post', '/api/devicestatus/', 'devicestatus', 'create']
  ].forEach(function ([method, path, collection, operation]) {
    it(method.toUpperCase() + ' ' + path + ' reports a generic storage failure', async function () {
      const storage = self.ctx[collection];
      const original = storage[operation];
      storage[operation] = failStorage;
      try {
        let response = request(self.app)[method](path).set('api-secret', known);
        if (method === 'post') response = response.send({device: 'fixture'});
        const failed = await response.expect(500);
        failed.body.message.should.equal('Storage Error');
        JSON.stringify(failed.body).should.not.match(/db\.internal|27017|storage unavailable/);
      } finally {
        storage[operation] = original;
      }
    });
  });

  it('reloads profiles only after storage confirms a delete', async function () {
    const assert = require('node:assert/strict');
    const EventEmitter = require('node:events');
    const bus = new EventEmitter();
    let notifications = 0;
    bus.on('data-received', () => { notifications++; });
    let deleteRecord;
    const collection = {deleteMany: () => deleteRecord()};
    const profiles = require('../lib/server/profile')('profiles', {
      bus: bus,
      store: {collection: () => collection}
    });
    deleteRecord = async () => { throw new Error('storage unavailable'); };
    await assert.rejects(profiles.remove(recordId), /storage unavailable/);
    assert.equal(notifications, 0);
    deleteRecord = async () => {
      assert.equal(notifications, 0);
      return {deletedCount: 1};
    };
    assert.deepEqual(await profiles.remove(recordId), {deletedCount: 1});
    assert.equal(notifications, 1);
  });
});
