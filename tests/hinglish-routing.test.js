'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');

const quoteBank = require('../src/quote-bank');
const lines = require('../src/lines');

test('HINGLISH_MODE=auto returns false at 5:20 PM IST and true at 9:10 PM IST', () => {
  const prev = process.env.HINGLISH_MODE;
  try {
    process.env.HINGLISH_MODE = 'auto';
    // 11:50 UTC = 17:20 IST (English slot)
    assert.equal(quoteBank.shouldUseHinglish(new Date('2026-12-29T11:50:00Z')), false);
    // 15:40 UTC = 21:10 IST (Hinglish slot for IG acct 0 / FB acct 0 only)
    assert.equal(quoteBank.shouldUseHinglish(new Date('2026-12-29T15:40:00Z')), true);
  } finally {
    if (prev === undefined) delete process.env.HINGLISH_MODE;
    else process.env.HINGLISH_MODE = prev;
  }
});

test('lines.compose with allowHinglish=false stays English even when HINGLISH_MODE=only', async () => {
  const prev = process.env.HINGLISH_MODE;
  try {
    process.env.HINGLISH_MODE = 'only';
    const picked = await lines.compose('growth', { allowHinglish: false });
    assert.notEqual(picked.engine, 'bank-hinglish');
  } finally {
    if (prev === undefined) delete process.env.HINGLISH_MODE;
    else process.env.HINGLISH_MODE = prev;
  }
});
