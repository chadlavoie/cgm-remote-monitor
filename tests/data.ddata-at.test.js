'use strict';

require('should');

const express = require('express');
const request = require('supertest');
const shiro = require('shiro-trie');

const createDData = require('../lib/data/ddata');
const ddataEndpoints = require('../lib/data/endpoints');

function makeCtx () {
  return {
    ctx: {
      ddata: createDData(),
      authorization: {
        isPermitted: function () { return function (req, res, next) { next(); }; },
        resolveWithRequest: function (req, callback) {
          const permissions = shiro.new();
          permissions.add(req.headers['x-test-perms'].split(','));
          callback(null, { shiros: [permissions] });
        },
        checkMultiple: function (permission, shiros) {
          return shiros.some(function (roles) { return roles.check(permission); });
        }
      }
    }
  };
}

function makeApp (setup) {
  const app = express();
  app.use('/api/v2/ddata', ddataEndpoints(app, setup.ctx));
  return app;
}

describe('Historical data collection read permission', function () {
  const COLLECTIONS = ['profiles', 'devicestatus', 'food', 'activity'];

  function filled () {
    const setup = makeCtx();
    setup.ctx.ddata.lastUpdated = Date.now();
    setup.ctx.ddata.profiles = [{ _id: 'p1' }];
    setup.ctx.ddata.devicestatus = [{ _id: 'd1' }];
    setup.ctx.ddata.food = [{ _id: 'f1' }];
    setup.ctx.ddata.activity = [{ _id: 'a1' }];
    setup.ctx.ddata.sgvs = [{ _id: 's1' }];
    setup.ctx.ddata.treatments = [{ _id: 't1' }];
    return setup;
  }

  function get (setup, perms) {
    return request(makeApp(setup)).get('/api/v2/ddata/at/' + new Date().toISOString()).set('x-test-perms', perms).expect(200);
  }

  it('empties the collections a caller with only entries and treatments read cannot read', function () {
    const setup = filled();
    return get(setup, 'api:entries:read,api:treatments:read').then(function (res) {
      COLLECTIONS.forEach(function (key) { res.body[key].should.eql([]); });
      res.body.sgvs.length.should.equal(1);
      res.body.treatments.length.should.equal(1);
      // the shared bundle is not mutated
      setup.ctx.ddata.profiles.length.should.equal(1);
    });
  });

  it('keeps exactly the collections the caller can read', function () {
    return get(filled(), 'api:entries:read,api:treatments:read,api:profile:read,api:food:read').then(function (res) {
      res.body.profiles.length.should.equal(1);
      res.body.food.length.should.equal(1);
      res.body.devicestatus.should.eql([]);
      res.body.activity.should.eql([]);
    });
  });

  it('leaves the bundle whole for a caller holding the wildcard', function () {
    return get(filled(), '*').then(function (res) {
      COLLECTIONS.forEach(function (key) { res.body[key].length.should.equal(1); });
    });
  });

  it('leaves the bundle whole for a caller holding read on every collection', function () {
    return get(filled(), '*:*:read').then(function (res) {
      COLLECTIONS.forEach(function (key) { res.body[key].length.should.equal(1); });
    });
  });
});
