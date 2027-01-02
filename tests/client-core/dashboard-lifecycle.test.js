'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const d3 = require('../fixtures/d3');
const { createSecureDOM } = require('../fixtures/secure-jsdom');
const { installDomGlobals, restoreDomGlobals } = require('../fixtures/dom-globals');

const dashboardPath = require.resolve('../../lib/client');
const chartPath = require.resolve('../../lib/client/chart');
const html = fs.readFileSync(path.join(__dirname, '../../views/index.html'), 'utf8');

describe('dashboard visibility lifecycle', function () {
  let env, domState, client, frames, handlers, mainEmits, timers, originalGlobals;
  let hidden, now, nextFrame, width, playedAlarms, browserErrors;

  beforeEach(function () {
    env = createSecureDOM(html);
    domState = installDomGlobals(env);
    hidden = false;
    now = Date.now();
    nextFrame = 0;
    width = 400;
    playedAlarms = 0;
    browserErrors = [];
    frames = new Map();
    handlers = { main: new Map(), alarm: new Map() };
    mainEmits = [];
    timers = new Map();
    originalGlobals = {};

    env.window.moment = require('moment-timezone');
    env.window.addEventListener('error', function (event) {
      browserErrors.push(event.message);
      event.preventDefault();
    });
    env.window.HTMLMediaElement.prototype.play = function () {
      playedAlarms++;
      return Promise.resolve();
    };
    Object.defineProperty(env.document, 'hidden', { get: () => hidden });
    env.document.querySelector('#chartContainer').getBoundingClientRect = () => ({ width, height: 600 });

    const requestFrame = function (callback) {
      frames.set(++nextFrame, callback);
      return nextFrame;
    };
    const cancelFrame = id => { frames.delete(id); };
    env.window.requestAnimationFrame = requestFrame;
    env.window.cancelAnimationFrame = cancelFrame;
    const setTimeout = global.setTimeout;
    const globals = {
      d3,
      location: env.window.location,
      requestAnimationFrame: requestFrame,
      cancelAnimationFrame: cancelFrame,
      setTimeout: function (callback, ...args) {
        const timer = setTimeout(callback, ...args);
        timers.set(timer, callback);
        return timer;
      },
      io: {
        connect: function (namespace) {
          const socket = namespace === '/alarm' ? handlers.alarm : handlers.main;
          return {
            connected: true,
            on: (event, callback) => socket.set(event, callback),
            emit: function (event) {
              if (namespace !== '/alarm') mainEmits.push(event);
            }
          };
        }
      }
    };
    for (const [name, value] of Object.entries(globals)) {
      originalGlobals[name] = Object.getOwnPropertyDescriptor(global, name);
      Object.defineProperty(global, name, { configurable: true, writable: true, value });
    }

    env.window.$.fn.tooltip = function () { return this; };
    const serverSettings = require('../fixtures/default-server-settings');
    env.window.$.ajax = function (request) {
      return {
        done: function (callback) {
          callback(request.url?.includes('status.json') ? serverSettings : {});
          return this;
        },
        fail: function () { return this; }
      };
    };

    delete require.cache[dashboardPath];
    delete require.cache[chartPath];
    client = require(dashboardPath);
    client.hashauth.initAuthentication = () => {};
    client.init();
  });

  afterEach(function () {
    client?.ctx?.bus.teardown();
    for (const timer of timers.keys()) clearTimeout(timer);
    for (const [name, descriptor] of Object.entries(originalGlobals)) {
      if (descriptor) Object.defineProperty(global, name, descriptor);
      else delete global[name];
    }
    delete require.cache[dashboardPath];
    delete require.cache[chartPath];
    restoreDomGlobals(domState);
  });

  function setHidden (value) {
    hidden = value;
    env.document.dispatchEvent(new env.window.Event('visibilitychange'));
  }

  function resize (value) {
    width = value;
    env.window.dispatchEvent(new env.window.Event('resize'));
  }

  function flushFrames () {
    for (let i = 0; i < 5 && frames.size; i++) {
      const callbacks = Array.from(frames.values());
      frames.clear();
      callbacks.forEach(callback => callback());
    }
    assert.equal(frames.size, 0, 'chart stopped scheduling frames');
  }

  function reading (mgdl, mills) {
    return { mgdl, mills, direction: 'Flat', type: 'sgv' };
  }

  function sendInitialReadings (latestMills = now - 300000) {
    handlers.main.get('dataUpdate')({
      sgvs: [reading(90, now - 12 * 3600000), reading(100, latestMills)],
      treatments: [],
      devicestatus: []
    });
  }

  it('defers hidden redraws and coalesces visibility and resize into one refresh', function () {
    sendInitialReadings();
    flushFrames();
    let contextDraws = 0;
    const addContextCircles = client.renderer.addContextCircles;
    client.renderer.addContextCircles = function () {
      contextDraws++;
      return addContextCircles();
    };

    setHidden(true);
    resize(405);
    handlers.main.get('dataUpdate')({ delta: true, sgvs: [reading(120, now)] });
    assert.equal(client.latestSGV.mgdl, 120);
    assert.equal(env.window.$('.currentBG').text(), '100');
    assert.equal(contextDraws, 0);
    assert.equal(frames.size, 0);

    setHidden(false);
    resize(410);
    resize(420);
    assert.equal(contextDraws, 0, 'draw waits until the next frame');
    flushFrames();

    assert.equal(contextDraws, 1);
    assert.equal(client.chart.prevChartWidth, 420);
    assert.equal(env.window.$('.currentBG').text(), '120');
    assert.deepEqual(browserErrors, []);
  });

  it('cancels a pending focus redraw when the page becomes hidden', function () {
    sendInitialReadings();
    flushFrames();
    let focusDraws = 0;
    const addFocusCircles = client.renderer.addFocusCircles;
    client.renderer.addFocusCircles = function () {
      focusDraws++;
      return addFocusCircles();
    };

    handlers.main.get('dataUpdate')({ delta: true, sgvs: [reading(120, now)] });
    assert.ok(frames.size > 0);
    setHidden(true);
    assert.equal(frames.size, 0);
    assert.equal(focusDraws, 0);

    setHidden(false);
    env.window.dispatchEvent(new env.window.PageTransitionEvent('pageshow', { persisted: true }));
    flushFrames();
    assert.equal(focusDraws, 1);
    assert.deepEqual(browserErrors, []);
  });

  it('keeps device history in a historical view across wake and resize', function () {
    sendInitialReadings();
    flushFrames();
    assert.deepEqual(mainEmits, []);

    const overlay = client.chart.theBrush.select('.overlay').node();
    function selectHistoryAt (x) {
      const event = { bubbles: true, cancelable: true, view: env.window, clientX: x };
      overlay.dispatchEvent(new env.window.MouseEvent('mousedown', event));
      env.window.dispatchEvent(new env.window.MouseEvent('mouseup', event));
    }

    selectHistoryAt(120);
    assert.equal(client.chart.inRetroMode(), true);
    assert.deepEqual(mainEmits, ['loadRetro']);
    const history = [{ _id: 'older', device: 'uploader', mills: now - 10 * 3600000 }];
    handlers.main.get('retroUpdate')({ devicestatus: history });
    flushFrames();
    assert.deepEqual(client.sbx.data.devicestatus, history);

    setHidden(true);
    setHidden(false);
    resize(420);
    flushFrames();
    assert.equal(client.chart.inRetroMode(), true);
    assert.deepEqual(client.sbx.data.devicestatus, history);

    selectHistoryAt(420);
    flushFrames();
    assert.equal(client.chart.inRetroMode(), false);
    assert.deepEqual(client.sbx.data.devicestatus, []);
    assert.deepEqual(mainEmits, ['loadRetro']);
    assert.deepEqual(browserErrors, []);
  });

  it('delivers a socket alarm against the latest reading while hidden', function () {
    sendInitialReadings();
    flushFrames();
    setHidden(true);
    handlers.main.get('dataUpdate')({ delta: true, sgvs: [reading(44, now)] });
    handlers.alarm.get('urgent_alarm')({ level: 2, group: 'default', title: 'Urgent LOW', message: 'BG Now: 44 mg/dl', timestamp: now });

    assert.equal(client.latestSGV.mgdl, 44);
    assert.equal(playedAlarms, 1);
    assert.ok(env.window.$('.container').hasClass('alarming'));
    assert.equal(frames.size, 0);
    assert.deepEqual(browserErrors, []);
  });

  it('raises the local stale-data alarm on a hidden clock tick', function () {
    sendInitialReadings(now - 15 * 60000 + 10000);
    flushFrames();
    setHidden(true);
    assert.equal(playedAlarms, 0);

    const clockTick = Array.from(timers.values()).find(callback => callback.name === 'updateClock');
    assert.ok(clockTick);
    const realNow = Date.now;
    try {
      Date.now = () => now + 15000;
      clockTick();
    } finally {
      Date.now = realNow;
    }

    assert.equal(playedAlarms, 1);
    assert.ok(env.window.$('.container').hasClass('alarming-timeago'));
    assert.equal(frames.size, 0);
    assert.deepEqual(browserErrors, []);
  });

  it('handles visibility and resize before the first dashboard data arrives', function () {
    setHidden(true);
    resize(405);
    setHidden(false);
    resize(420);
    flushFrames();

    assert.equal(client.chart, undefined);
    assert.deepEqual(browserErrors, []);
    sendInitialReadings();
    flushFrames();
    assert.equal(client.chart.prevChartWidth, 420);
  });

  it('waits until visible to draw when the first reading arrives hidden', function () {
    setHidden(true);
    sendInitialReadings();

    assert.equal(client.latestSGV.mgdl, 100);
    assert.ok(!client.chart, 'chart was not created while hidden');
    assert.equal(frames.size, 0);
    setHidden(false);
    flushFrames();
    assert.ok(client.chart);
    assert.equal(env.window.$('.currentBG').text(), '100');
    assert.deepEqual(browserErrors, []);
  });
});
