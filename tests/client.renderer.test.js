'use strict';

require('should');

let renderer = require('../lib/client/renderer');

describe('renderer', () => {
  describe('bubbleScale', () => {
    const MAX_DELTA = 0.0001;
    const PREV_CHART_WIDTHS = [
      { width: 400, expectedScale: 3.5 }
      , { width: 500, expectedScale: 2.625 }
      , { width: 900, expectedScale: 1.75 }    ];

    PREV_CHART_WIDTHS.forEach((prev) => {
      describe(`prevChartWidth < ${prev.width}`, () => {
        let mockClient = {
          utils: true
          , chart: { prevChartWidth: prev.width }
          , focusRangeMS: true
        };
        it('scales correctly', () => {
          renderer(mockClient, {}).bubbleScale().should.be.approximately(prev.expectedScale, MAX_DELTA);
        });
      });
    });
  });

  describe('highlightBrushPoints', () => {
    const BRUSH_EXTENTS = [
      { mills: 100, times: [200, 300], expectedOpacity: 0.5, expectation: 'Uses default opacity' }
      , { mills: 300, times: [100, 200], expectedOpacity: 0.5, expectation: 'Uses default opacity' }
      , { mills: 200, times: [100, 300], expectedOpacity: 1, expectation: 'Calculates opacity' }    ];

    BRUSH_EXTENTS.forEach((extent) => {
      let mockData = {
        mills: extent.mills
      };

      let mockClient = {
        chart: {
          brush: {
            extent: () => {
              let extents = [];
              for (let time of extent.times) {
                extents.push({ getTime: () => {
                  return time;
                }});
              }
              return extents;
            }
          }
          , futureOpacity: (millsDifference) => { return 1; }
          , createAdjustedRange: () => { return [
            { getTime: () => { return extent.times[0]}},
            { getTime: () => { return extent.times[1]}}
          ] }
        }
        , latestSGV: { mills: 120 }
      };

      describe(`data.mills ${extent.mills} and chart().brush.extent() times ${extent.times}`, () => {
        it(extent.expectation, () => {
          var selectedRange = mockClient.chart.createAdjustedRange();
          var from = selectedRange[0].getTime();
          var to = selectedRange[1].getTime();
          renderer(mockClient, {}).highlightBrushPoints(mockData, from, to).should.equal(extent.expectedOpacity);
        });
      });
    });
  });

  describe('addBasals without an active profile', () => {
    it('clears stale basal paths without interrupting redraws', () => {
      let cleared = 0;
      const mockClient = {
        settings: {isEnabled: () => true, extendedSettings: { basal: { render: 'default' } }},
        sbx: {data: {profile: null}},
        chart: {
          createAdjustedRange: () => [new Date(0), new Date(1)],
          basals: {selectAll: () => ({remove: () => {cleared++;}})}
        },
        translate: value => value
      };
      const basals = renderer(mockClient, {});
      basals.addBasals(mockClient);
      basals.addBasals(mockClient);
      cleared.should.equal(2);
    });

    it('shows an inline notice and offers the token-preserving editor only if permitted', () => {
      const { JSDOM } = require('jsdom');
      const dom = new JSDOM('<div class="bgStatus"><div class="majorPills"></div></div>');
      const oldDocument = global.document;
      global.document = dom.window.document;
      const permissions = new Set(['api:profile:read']);
      let enabled = true;
      const mockClient = {
        settings: {isEnabled: () => enabled, extendedSettings: {basal: {render: 'default'}}},
        sbx: {data: {profile: null}},
        chart: {
          createAdjustedRange: () => [new Date(0), new Date(1)],
          basals: {selectAll: () => ({remove: () => {}})}
        },
        authorized: {},
        isAuthorized: permission => permissions.has(permission),
        browserUtils: {queryParms: () => ({token: 'demo+role&value'})},
        translate: value => value
      };
      const basals = renderer(mockClient, {});
      try {
        basals.addBasals(mockClient);
        const notice = document.getElementById('profile-setup');
        notice.getAttribute('role').should.equal('status');
        notice.textContent.should.equal('No active basal profile');
        (notice.querySelector('a') === null).should.equal(true);
        permissions.add('api:profile:update');
        basals.addBasals(mockClient);
        notice.querySelector('a').getAttribute('href').should.equal('/profile?token=demo%2Brole%26value');
        permissions.delete('api:profile:read');
        basals.addBasals(mockClient);
        (notice.querySelector('a') === null).should.equal(true);
        enabled = false;
        basals.addBasals(mockClient);
        (document.getElementById('profile-setup') === null).should.equal(true);
      } finally {
        global.document = oldDocument;
        dom.window.close();
      }
    });

  });
});
