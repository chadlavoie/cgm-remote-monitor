'use strict';

const assert = require('node:assert/strict');
const connect = require('socket.io-client');
const request = require('supertest');
const policy = require('../lib/server/socket-origin');

describe('Socket origin policy', function () {
  function accepts (env, headers, encrypted = false) {
    const req = { headers, socket: { remoteAddress: '127.0.0.1', encrypted } };
    let accepted;
    policy(env).check(req, {}, err => { accepted = !err; });
    return accepted;
  }

  it('matches the browser scheme, normalized host and effective port', function () {
    const env = { trustProxy: 'false' };
    const host = 'Site.Test:443';
    assert.ok(accepts(env, { host, origin: 'https://site.test' }, true));
    assert.ok(accepts(env, { host: '[::1]:1337', origin: 'http://[::1]:1337' }));
    for (const origin of ['http://site.test', 'https://site.test:444', 'https://sub.site.test',
      'https://site.test.example', 'https://site.test/', 'null', '', 'file://site.test',
      'https://user@site.test', 'https://site.test?', 'https://site.test#', 'https://site.test:65536',
      'https://site.test, https://other.test', 'https://site.test\\', ['https://site.test']]) {
      assert.equal(accepts(env, { host, origin }, true), false);
    }
  });

  it('respects proxy trust and the external port with Nightscout Pro headers', function () {
    const headers = { host: 'internal:1337', 'x-forwarded-host': 'site.test:8443',
      'x-forwarded-proto': 'https', origin: 'https://site.test:8443' };
    for (const trustProxy of ['', '1', 'true', '127.0.0.1']) {
      assert.ok(accepts({ trustProxy }, headers));
      assert.equal(accepts({ trustProxy }, { ...headers, origin: 'https://site.test' }), false);
    }
    for (const trustProxy of ['false', '192.0.2.1']) {
      assert.equal(accepts({ trustProxy }, headers), false);
      assert.ok(accepts({ trustProxy }, { ...headers, origin: 'http://internal:1337' }));
    }
  });

  it('accepts what the browser reports as same-origin when a proxy rewrites the host', function () {
    // An edge that rewrites Host and sends no X-Forwarded-Host: the site's
    // own address is internal, so only the browser can say where it is.
    const rewritten = { host: 'tenant.backends.internal', 'x-forwarded-proto': 'https',
      origin: 'https://site.test' };
    for (const trustProxy of ['', 'false', '1', '192.0.2.1']) {
      assert.ok(accepts({ trustProxy }, { ...rewritten, 'sec-fetch-site': 'same-origin' }));
      for (const site of [undefined, 'same-site', 'cross-site', 'none', 'same-origin, cross-site']) {
        assert.equal(accepts({ trustProxy }, { ...rewritten, 'sec-fetch-site': site }), false);
      }
    }
    for (const origin of ['null', '', 'https://site.test/', 'https://user@site.test']) {
      assert.equal(accepts({}, { ...rewritten, origin, 'sec-fetch-site': 'same-origin' }), false);
    }
  });

  it('keeps HTTP CORS independent and exceptions exact and per instance', function () {
    const headers = { host: 'site.test', origin: 'https://remote.test' };
    const env = { extendedSettings: { cors: { allowOrigin: '*' } } };
    assert.equal(accepts(env, headers), false);
    const custom = { socketAllowedOrigins: 'https://first.test, https://REMOTE.test:443' };
    assert.ok(accepts(custom, headers));
    assert.equal(accepts(custom, { ...headers, origin: 'https://remote.test:8443' }), false);
    assert.equal(accepts(env, headers), false);
    for (const socketAllowedOrigins of ['*', 'null', 'https://*.test', 'https://site.test/path', 'https://user@site.test']) {
      assert.throws(() => policy({ socketAllowedOrigins }), /SOCKET_ALLOWED_ORIGINS/);
    }
  });

  it('keeps native clients and same-origin GETs, and checks browser fetch metadata when Origin is absent', function () {
    assert.ok(accepts({}, {}));
    assert.ok(accepts({}, { 'sec-fetch-site': 'same-origin' }));
    assert.equal(accepts({}, { 'sec-fetch-site': 'cross-site' }), false);
    assert.equal(accepts({}, { 'sec-fetch-site': 'same-site' }), false);
  });
});

describe('Socket origin enforcement', function () {
  this.timeout(15000);
  const viewer = 'https://viewer.test';
  const otherViewer = 'https://other-viewer.test';
  const polling = '/socket.io/?EIO=4&transport=polling';
  let site;
  let baseUrl;

  before(async function () {
    const envKeys = ['SOCKET_ALLOWED_ORIGINS', 'INSECURE_USE_HTTP', 'API_SECRET', 'HOSTNAME'];
    const savedEnv = new Map(envKeys.map(key => [key, process.env[key]]));
    try {
      process.env.SOCKET_ALLOWED_ORIGINS = viewer;
      site = await require('./fixtures/api3/instance').create({ useHttps: false, authDefaultRoles: 'readable' });
      baseUrl = 'http://127.0.0.1:' + site.server.address().port;
    } finally {
      for (const [key, value] of savedEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  after(function () {
    site?.ctx.bus.teardown();
  });

  async function open (transport, headers, namespace = '') {
    const client = connect(baseUrl + namespace, {
      transports: [transport], forceNew: true, reconnection: false, timeout: 3000,
      extraHeaders: headers
    });
    try {
      await new Promise((resolve, reject) => {
        client.once('connect', resolve);
        client.once('connect_error', reject);
      });
      if (!namespace) {
        const permissions = await client.timeout(3000).emitWithAck('authorize', {});
        assert.equal(permissions.read, true);
        assert.equal(permissions.write, false);
      }
    } finally {
      client.disconnect();
    }
  }

  for (const transport of ['polling', 'websocket']) {
    it('checks ' + transport + ' on the dashboard, alarm and storage namespaces', async function () {
      for (const namespace of ['', '/alarm', '/storage']) {
        await open(transport, {}, namespace);
        await open(transport, { Origin: baseUrl }, namespace);
        await open(transport, { Origin: viewer }, namespace);
        await assert.rejects(open(transport, { Origin: otherViewer }, namespace), /xhr poll error|websocket error/);
      }
    });
  }

  it('keeps polling and WebSocket upgrades working behind a host-rewriting proxy', async function () {
    const client = connect(baseUrl, {
      transports: ['polling', 'websocket'], forceNew: true, reconnection: false, timeout: 3000,
      extraHeaders: {
        Host: 'tenant.backends.internal',
        Origin: 'https://site.test',
        'X-Forwarded-Proto': 'https',
        'Sec-Fetch-Site': 'same-origin'
      }
    });

    try {
      const engine = client.io.engine;
      await new Promise((resolve, reject) => {
        engine.once('upgrade', resolve);
        engine.once('upgradeError', reject);
        client.once('connect_error', reject);
      });
      assert.equal(engine.transport.name, 'websocket');
      const permissions = await client.timeout(3000).emitWithAck('authorize', {});
      assert.equal(permissions.read, true);
    } finally {
      client.disconnect();
    }
  });

  it('sets polling CORS for configured viewers and keeps legacy polling available', async function () {
    const http = request(baseUrl);
    await http.options(polling).set('Origin', viewer).set('Access-Control-Request-Method', 'POST')
      .expect(204).expect('Access-Control-Allow-Origin', viewer);
    await http.get(polling).set('Origin', viewer).expect(200).expect('Access-Control-Allow-Origin', viewer);
    const denied = await http.get(polling).set('Origin', otherViewer).expect(400);
    assert.equal(denied.headers['access-control-allow-origin'], undefined);
    await http.get(polling.replace('EIO=4', 'EIO=3')).expect(200);
  });
});
