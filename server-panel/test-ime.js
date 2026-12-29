'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { shouldBlockEnter } = require('./ime-guard');

test('blocks Enter during composition, including legacy keyCode 229', () => {
  assert.equal(shouldBlockEnter({ key: 'Enter', isComposing: true }, null, 1000), true);
  assert.equal(shouldBlockEnter({ key: 'Process', keyCode: 229 }, null, 1000), true);
  assert.equal(shouldBlockEnter({ key: 'Enter' }, { active: true }, 1000), true);
});

test('blocks Enter for 500 ms after composition and allows it afterwards', () => {
  const state = { active: false, ended: 1000 };
  assert.equal(shouldBlockEnter({ key: 'Enter' }, state, 1499), true);
  assert.equal(shouldBlockEnter({ key: 'Enter' }, state, 1500), false);
  assert.equal(shouldBlockEnter({ key: 'a' }, state, 1499), false);
});
