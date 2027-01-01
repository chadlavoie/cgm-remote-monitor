'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { mock } = require('node:test');
const { Script } = require('node:vm');
const moment = require('moment-timezone');
const createProfile = require('../lib/profilefunctions');
const createBoluscalc = require('../lib/client/boluscalc');
const { createSecureDOM } = require('./fixtures/secure-jsdom');

const eventTime = '2026-01-10T04:00:00Z';
const switchTime = Date.parse('2026-01-10T01:00:00Z');
const jquery = new Script(readFileSync(require.resolve('jquery'), 'utf8'));

function schedule (value) {
  return [{ time: '00:00', value }];
}

function profileFor (units, sensitivity, carbRatio, low, high) {
  return {
    units, timezone: 'UTC', dia: 3,
    basal: schedule(1), sens: schedule(sensitivity), carbratio: schedule(carbRatio),
    target_low: schedule(low), target_high: schedule(high)
  };
}

function profileRecord (store, startDate = '2026-01-01T00:00:00Z') {
  return { defaultProfile: 'Default', startDate, store };
}

function aapsSwitch (profile, percentage, timeshift = 0) {
  return {
    eventType: 'Profile Switch', mills: switchTime, created_at: new Date(switchTime).toISOString(),
    profile: `Default (${percentage}%)`, originalProfileName: 'Default', enteredBy: 'AndroidAPS',
    percentage, timeshift, duration: 0, profileJson: JSON.stringify(profile)
  };
}

function withWizard (profiles, units, run) {
  const dom = createSecureDOM(`
    <select id="bc_profile"></select>
    <input id="bc_nowtime" type="checkbox" checked>
    <input id="bc_othertime" type="checkbox" checked>
    <input id="bc_eventDateValue"><input id="bc_eventTimeValue">
    <input id="bc_usebg" type="checkbox" checked><input id="bc_bg">
    <input id="bc_usecarbs" type="checkbox" checked><input id="bc_carbs" value="60">
    <input id="bc_useiob" type="checkbox"><input id="bc_usecob" type="checkbox">
    <input id="bc_useinsulin" type="checkbox" checked><input id="bc_othercorrection" value="0">
  `, { runScripts: 'outside-only' });
  try {
    jquery.runInContext(dom.dom.getInternalVMContext());
    const $ = dom.window.jQuery;
    const profile = createProfile(profiles, { moment });
    const utils = {
      mergeInputTime: (clock, date) => moment.utc(`${date}T${clock}`, 'YYYY-MM-DDTHH:mm', true)
    };
    const client = {
      translate: value => value, plugins: () => ({ calcTotal: () => ({}) }), ctx: { moment }, utils,
      settings: { units, enable: ['profile'], extendedSettings: { profile: { multiple: true } } },
      browserUtils: { getLastOpenedDrawer: () => '#boluscalcDrawer' },
      profilefunctions: profile, sbx: { data: { profile }, lastSGVEntry: () => null }
    };
    const boluscalc = createBoluscalc(client, $);
    return run({ $, profile, boluscalc, sbx: client.sbx });
  } finally {
    dom.cleanup();
  }
}

function calculate ({ profiles, treatments = [], chosenProfile, time = eventTime, units = 'mg/dl', bg = 200 }) {
  return withWizard(profiles, units, ({ $, profile, boluscalc }) => {
    profile.updateTreatments(treatments, [], []);
    const selected = chosenProfile || profile.activeProfileToTime(Date.parse(time));
    $('#bc_profile').append($('<option>').val(selected).text(selected));
    $('#bc_eventDateValue').val(moment.utc(time).format('YYYY-MM-DD'));
    $('#bc_eventTimeValue').val(moment.utc(time).format('HH:mm'));
    $('#bc_bg').val(bg);
    return boluscalc.calculateInsulin();
  });
}

function assertValues (record, expected) {
  for (const [field, value] of Object.entries(expected)) {
    assert.ok(Math.abs(record[field] - value) < 0.001, `${field}: expected ${value}, got ${record[field]}`);
  }
}

describe('Bolus Wizard profile selection', function () {
  for (const [percentage, isf, ic, insulin] of [[50, 100, 20, 3.8], [150, 100 / 3, 20 / 3, 11.4]]) {
    it(`applies an active AndroidAPS ${percentage}% profile switch`, function () {
      const stored = profileFor('mg/dl', 50, 10, 100, 120);
      const record = calculate({ profiles: [profileRecord({ Default: stored })], treatments: [aapsSwitch(stored, percentage)] });
      assert.match(record.profile, new RegExp(`^Default \\(${percentage}%\\)`));
      assertValues(record, { isf, ic, targetBGLow: 100, targetBGHigh: 120, insulin });
    });
  }

  it('reads the schedule at 02:00 when a two-hour shift is active at 04:00', function () {
    const stored = profileFor('mg/dl', 50, 10, 100, 120);
    stored.sens.push({ time: '03:00', value: 25 });
    stored.carbratio.push({ time: '03:00', value: 5 });
    stored.target_low.push({ time: '03:00', value: 80 });
    stored.target_high.push({ time: '03:00', value: 100 });
    const record = calculate({ profiles: [profileRecord({ Default: stored })], treatments: [aapsSwitch(stored, 100, 7200000)] });
    assertValues(record, { isf: 50, ic: 10, targetBGLow: 100, targetBGHigh: 120, insulin: 7.6 });
  });

  it('uses the distinct values of a profile selected while an AndroidAPS switch is active', function () {
    const stored = profileFor('mg/dl', 50, 10, 100, 120);
    const other = profileFor('mg/dl', 40, 12, 90, 110);
    const record = calculate({
      profiles: [profileRecord({ Default: stored, Other: other })], treatments: [aapsSwitch(stored, 50)], chosenProfile: 'Other'
    });
    assert.equal(record.profile, 'Other');
    assertValues(record, { isf: 40, ic: 12, targetBGLow: 90, targetBGHigh: 110, insulin: 7.25 });
  });

  it('leaves the calculation empty when the selected profile has no stored values', function () {
    const profiles = [profileRecord({ Default: profileFor('mg/dl', 50, 10, 100, 120), Other: null })];
    assert.deepEqual(calculate({ profiles, chosenProfile: 'Other' }), {});
  });

  it('converts a chosen mmol/L profile on an mg/dL display', function () {
    const profiles = [profileRecord({ Default: profileFor('mg/dl', 40, 12, 90, 110), Other: profileFor('mmol', 3, 10, 5, 7) })];
    const record = calculate({ profiles, chosenProfile: 'Other', bg: 250 });
    assertValues(record, { isf: 54.04677, ic: 10, targetBGLow: 90.07795, targetBGHigh: 126.10913, insulin: 8.3 });
  });

  it('converts the event-time profile units when the current profile has different units', function () {
    const profiles = [
      profileRecord({ Default: profileFor('mmol', 3, 10, 5, 7) }, '2026-01-10T05:00:00Z'),
      profileRecord({ Default: profileFor('mg/dl', 54, 10, 90, 126) })
    ];
    const record = calculate({ profiles, units: 'mmol', bg: 13.9 });
    assertValues(record, { isf: 2.9974, ic: 10, targetBGLow: 4.99567, targetBGHigh: 6.99394, insulin: 8.3 });
  });

  it('uses the historical profile timezone to select a scheduled value', function () {
    const historical = profileFor('mg/dl', 50, 10, 100, 120);
    historical.sens.push({ time: '03:00', value: 40 }, { time: '22:00', value: 25 });
    const current = { ...profileFor('mg/dl', 50, 10, 100, 120), timezone: 'America/New_York' };
    const profiles = [
      profileRecord({ Default: current }, '2026-01-10T05:00:00Z'),
      profileRecord({ Default: historical })
    ];
    const record = calculate({ profiles });
    assertValues(record, { isf: 40, insulin: 8 });
  });

  it('uses the historical switch if the selected current profile is absent at the event time', function () {
    const stored = profileFor('mg/dl', 50, 10, 100, 120);
    const record = calculate({
      profiles: [profileRecord({ Default: stored })], treatments: [aapsSwitch(stored, 50)], chosenProfile: 'Current (150%)@@@@@1'
    });
    assert.match(record.profile, /^Default \(50%\)/);
    assertValues(record, { isf: 100, ic: 20, insulin: 3.8 });
  });

  it('updates the open live drawer when the default switches and keeps an explicit alternative', function () {
    const stored = profileFor('mg/dl', 50, 10, 100, 120);
    const other = profileFor('mg/dl', 40, 12, 90, 110);
    mock.timers.enable({ apis: ['Date'], now: Date.parse(eventTime) });
    try {
      withWizard([profileRecord({ Default: stored, Other: other })], 'mg/dl', ({ $, profile, boluscalc, sbx }) => {
        $('#bc_othertime').prop('checked', false);
        boluscalc.prepare();
        assert.equal($('#bc_profile').val(), 'Default');

        const mills = Date.now() - 60000;
        profile.updateTreatments([{ ...aapsSwitch(stored, 50), mills, created_at: new Date(mills).toISOString(), duration: 3 }], [], []);
        boluscalc.updateVisualisations(sbx);
        assert.match($('#bc_profile').val(), /^Default \(50%\)/);
        assertValues(boluscalc.record, { isf: 100, ic: 20 });

        $('#bc_profile').val('Other');
        mock.timers.tick(3 * 60000);
        boluscalc.updateVisualisations(sbx);
        assert.equal($('#bc_profile').val(), 'Other');
        assertValues(boluscalc.record, { isf: 40, ic: 12 });

        $('#bc_profile').prop('selectedIndex', 0);
        boluscalc.updateVisualisations(sbx);
        assert.equal($('#bc_profile').val(), 'Default');
        assertValues(boluscalc.record, { isf: 50, ic: 10 });
      });
    } finally {
      mock.timers.reset();
    }
  });

  it('loads the live profile after the drawer opens without profile data', function () {
    withWizard([], 'mg/dl', ({ $, boluscalc, profile, sbx }) => {
      $('#bc_othertime').prop('checked', false);
      delete sbx.data.profile;
      boluscalc.prepare();
      assert.deepEqual(boluscalc.record, {});

      profile.loadData([profileRecord({ Default: profileFor('mg/dl', 50, 10, 100, 120) })]);
      sbx.data.profile = profile;
      boluscalc.updateVisualisations(sbx);
      assert.equal($('#bc_profile').val(), 'Default');
      assertValues(boluscalc.record, { isf: 50, ic: 10 });
    });
  });
});
