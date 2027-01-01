'use strict';

const assert = require('node:assert/strict');
const moment = require('moment');
const { createSecureDOM } = require('../fixtures/secure-jsdom');
const domGlobals = require('../fixtures/dom-globals');

const reportModule = '../../lib/report_plugins/treatments';
const id = '2e621563-aaf7-4c15-87bd-4bfd3292f5ca';
const baseUrl = '/api/v1/meal-captures';
const analysisUrl = baseUrl + '/' + id + '/analysis';
const photoUrl = baseUrl + '/' + id + '/photo';
const timestamp = '2026-12-31T13:24:00.000Z';
const headers = {'api-secret': 'fixture'};

function json (data) {
  return {ok: true, json: async function () { return data; }};
}

function run (status, foods, estimates) {
  return {status, model: 'test-model', requestedAt: timestamp, result: foods && {foods, estimates}};
}

// Allow native disclosure toggle events and FileReader callbacks to run.
async function until (check) {
  for (let attempt = 0; attempt < 80; attempt++) {
    if (check()) return;
    await new Promise(function (resolve) { setTimeout(resolve, 5); });
  }
  assert.ok(check(), 'expected the report to finish updating');
}

describe('Treatments report meal analysis', function () {
  let env, dom, $, calls, timers, plugin, client;

  beforeEach(function () {
    env = createSecureDOM();
    dom = domGlobals.installDomGlobals(env);
    $ = env.window.$;
    env.window.moment = moment;
    const profile = {
      applyTimezone: function (value) { return value.utc(); },
      getCurrentProfile: function () { return {units: 'mg/dL'}; }
    };
    client = {
      careportal: {resolveEventName: function (value) { return value; }},
      hashauth: {isAuthenticated: function () { return true; }},
      headers: function () { return headers; },
      sbx: {data: {profile}},
      settings: {timeFormat: 24, units: 'mg/dl'},
      translate: function (text, options) {
        return text.replace(/%(\d+)/g, function (match, index) { return options?.params?.[index - 1] ?? match; });
      }
    };
    env.window.Nightscout = {client, report_plugins: {
      consts: {ORDER_NEWESTONTOP: 'newest'},
      utils: {localeDate: function (value) { return value; }}
    }};
    plugin = require(reportModule)();
    $('body').append(plugin.html(client));

    calls = [];
    timers = new Map();
    let nextTimer = 5000;
    const setTimeout = env.window.setTimeout.bind(env.window);
    const clearTimeout = env.window.clearTimeout.bind(env.window);
    env.window.setTimeout = function (callback, delay) {
      if (delay !== 2000) return setTimeout(callback, delay);
      timers.set(++nextTimer, callback);
      return nextTimer;
    };
    env.window.clearTimeout = function (timer) {
      if (!timers.delete(timer)) clearTimeout(timer);
    };
  });

  afterEach(function () {
    delete require.cache[require.resolve(reportModule)];
    domGlobals.restoreDomGlobals(dom);
  });

  function render (linked) {
    const day = '2026-12-31';
    const treatments = linked ? [{_id: 'fixture', mealCaptureId: id, eventType: 'Note', created_at: timestamp}] : [];
    plugin.report({[day]: {treatments}}, [day], {order: 'oldest', units: 'mg/dl'});
  }

  function mockFetch (respond) {
    env.window.fetch = async function (url, options) {
      const method = options.method || 'GET';
      calls.push({url, method});
      assert.deepEqual(options.headers, headers);
      return respond(url, method);
    };
  }

  it('keeps previous results visible, polls an open treatment photo and lets an authorized user re-analyze', async function () {
    const old = run('succeeded', ['<img src=x onerror=alert(1)>']);
    const estimate = run('succeeded', ['Tortilla', 'Black beans'], {
      items: [
        {name: 'Tortilla', portion: '2 medium shells', weightGrams: 90, carbsGrams: 40, proteinGrams: 5, fatGrams: 5},
        {name: 'Black beans', portion: '2 tablespoons', weightGrams: 40, carbsGrams: 8, proteinGrams: 3, fatGrams: 0}
      ],
      carbsGrams: 48,
      proteinGrams: 8,
      fatGrams: 5,
      foodWeightGrams: 130
    });
    const queued = {enabled: true, canReanalyze: true, runs: [run('queued'), old]};
    let reads = 0;
    let writes = 0;
    mockFetch(function (url, method) {
      if (url === photoUrl) {
        return {ok: true, blob: async function () { return new env.window.Blob(['original'], {type: 'image/jpeg'}); }};
      }
      assert.equal(url, analysisUrl);
      if (method === 'POST') {
        return ++writes === 1 ? json({...queued, runs: [run('queued'), estimate, old]}) : {ok: false, status: 409};
      }
      if (!reads++) return json(queued);
      return json({enabled: true, canReanalyze: true, runs: [estimate, old]});
    });
    render(true);

    const disclosure = $('#treatments-report details.meal-photo')[0];
    assert.deepEqual(calls, []);
    disclosure.open = true;
    await until(function () { return timers.size === 1 && !!$(disclosure).find('a[download]').length; });
    assert.match($(disclosure).find('.meal-analysis-status').text(), /queued/);
    assert.match($(disclosure).find('.meal-analysis-history').text(), /<img src=x onerror=alert\(1\)>/);
    assert.equal($(disclosure).find('.meal-analysis [onerror]').length, 0);
    assert.equal($(disclosure).find('.meal-reanalyze').prop('disabled'), true);

    const [timer, poll] = timers.entries().next().value;
    timers.delete(timer);
    poll();
    await until(function () { return $(disclosure).find('.meal-estimate').length; });
    const estimateText = $(disclosure).find('.meal-estimate').text();
    assert.match(estimateText, /Nutrition estimate/);
    assert.match(estimateText, /Photo and measured food weight \(130 g\)/);
    assert.match(estimateText, /Estimated total · Carbs 48 g · Protein 8 g · Fat 5 g/);
    assert.match(estimateText, /Tortilla · 2 medium shells · Estimated weight 90 g · Carbs 40 g · Protein 5 g · Fat 5 g/);
    assert.match(estimateText, /Black beans · 2 tablespoons · Estimated weight 40 g · Carbs 8 g · Protein 3 g · Fat 0 g/);
    assert.equal(timers.size, 0);
    assert.equal($(disclosure).find('.meal-reanalyze').prop('disabled'), false);

    $(disclosure).find('.meal-reanalyze').trigger('click');
    await until(function () { return timers.size === 1; });
    assert.equal(calls.filter(function (call) { return call.method === 'POST'; }).length, 1);
    assert.match($(disclosure).find('.meal-estimate').text(), /Carbs 48 g/);
    disclosure.open = false;
    await until(function () { return timers.size === 0; });

    disclosure.open = true;
    await until(function () { return !$(disclosure).find('.meal-reanalyze').prop('disabled'); });
    $(disclosure).find('.meal-reanalyze').trigger('click');
    await until(function () { return $(disclosure).find('.meal-reanalyze').prop('hidden'); });
    assert.match($(disclosure).find('.meal-analysis-status').text(), /Maximum food analysis runs reached/);
    assert.match($(disclosure).find('.meal-estimate').text(), /Carbs 48 g/);
  });

  it('shows analysis history for a standalone capture even when its photo is unavailable', async function () {
    mockFetch(function (url) {
      if (url === baseUrl) return json([{id, capturedAt: timestamp}]);
      if (url === photoUrl) return {ok: false, status: 404};
      assert.equal(url, analysisUrl);
      return json({enabled: true, canReanalyze: false, runs: [
        {...run('failed'), error: 'Provider timed out'},
        run('succeeded', ['Salad'], {
          items: [{name: 'Salad', portion: '1 side salad', weightGrams: null, carbsGrams: null, fatGrams: 0}],
          carbsGrams: null,
          fatGrams: 0
        })
      ]});
    });
    render(false);

    $('#meal-captures-report > details')[0].open = true;
    await until(function () { return $('#meal-captures-report details.meal-photo').length > 0; });
    const disclosure = $('#meal-captures-report details.meal-photo')[0];
    disclosure.open = true;
    await until(function () { return $(disclosure).text().includes('Meal photo unavailable'); });
    assert.match($(disclosure).find('.meal-analysis-status').text(), /failed/);
    assert.match($(disclosure).find('.meal-analysis-history').text(), /Provider timed out/);
    const estimateText = $(disclosure).find('.meal-estimate').text();
    assert.match(estimateText, /Photo only/);
    assert.match(estimateText, /Estimated total · Carbs Unknown · Protein Unknown · Fat 0 g/);
    assert.match(estimateText, /Salad · 1 side salad · Carbs Unknown · Protein Unknown · Fat 0 g/);
    assert.doesNotMatch(estimateText, /Estimated weight/);
    assert.equal($(disclosure).find('.meal-reanalyze').prop('hidden'), true);
    assert.equal(timers.size, 0);
  });
});
