'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { env } = require('../src/config');
const { shouldSkipYoutube } = require('../src/run');
const library = require('../src/library');

test('shouldSkipYoutube skips 9:10 PM IST slot and allows 5:20 PM IST slot when YT_ONCE_DAILY=1', () => {
  const prev = env.YT_ONCE_DAILY;
  try {
    env.YT_ONCE_DAILY = '1';
    // 11:50 UTC = 17:20 IST (allowed)
    assert.equal(shouldSkipYoutube(new Date('2027-01-01T11:50:00Z')), null);
    // 15:40 UTC = 21:10 IST (skipped)
    const reason = shouldSkipYoutube(new Date('2027-01-01T15:40:00Z'));
    assert.ok(reason && reason.startsWith('skipped:'), `got ${reason}`);
  } finally {
    if (prev === undefined) delete env.YT_ONCE_DAILY;
    else env.YT_ONCE_DAILY = prev;
  }
});

test('pickYtTrack filters out non-moody tracks when YT_MOODY_MUSIC=1', () => {
  const prev = env.YT_MOODY_MUSIC;
  try {
    env.YT_MOODY_MUSIC = '1';
    const bad = /(motor hums|outlaw's farewell|everlasting arms|moonlight in mexico|tales from southern mexico|serenade wicked)/i;
    for (const mood of ['growth', 'heartbreak', 'motivation']) {
      for (let i = 0; i < 6; i++) {
        const picked = library.pickYtTrack(mood);
        assert.ok(picked && picked.path, `missing track for ${mood}`);
        assert.ok(!bad.test(path.basename(picked.path)), `unexpected non-moody track: ${path.basename(picked.path)}`);
      }
    }
  } finally {
    if (prev === undefined) delete env.YT_MOODY_MUSIC;
    else env.YT_MOODY_MUSIC = prev;
  }
});
