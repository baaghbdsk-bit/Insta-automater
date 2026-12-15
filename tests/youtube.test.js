'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildShortTitle } = require('../src/publish/youtube');

test('buildShortTitle cuts at clause boundary and includes #shorts #quotes without ellipsis', () => {
  const q = 'Not every battle deserves your energy, especially when winning would mean spending more time with people who have already disturbed your peace.';
  const title = buildShortTitle(q);
  assert.equal(title, 'Not every battle deserves your energy #shorts #quotes');
  assert.ok(title.length <= 70);
  assert.ok(!title.includes('...'));
});

test('buildShortTitle uses first sentence when short enough', () => {
  const q = 'You did not lose them all at once. You lost them in the small texts you decided not to send.';
  const title = buildShortTitle(q);
  assert.equal(title, 'You did not lose them all at once #shorts #quotes');
});
