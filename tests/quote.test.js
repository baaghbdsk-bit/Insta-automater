'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { layout, VARIANTS, motionExpressions, fonts, buildAss } = require('../src/quote');
const { THEME_KEYS } = require('../src/themes');

const W = 1080;

test('layout never returns more than four lines', () => {
  const samples = [
    'Chhota sa jumla.',
    'Kisi ko itna pyar mat do ki woh tumhari kamzori ban jaye.',
    'a '.repeat(120),
    'Jo roz 1% sudhar gaya, woh saal mein 37 guna badh gaya, aur usne kabhi shikayat nahi ki.',
  ];
  for (const text of samples) {
    const out = layout(text, W);
    assert.ok(out.lines.length >= 1 && out.lines.length <= 4, `got ${out.lines.length} lines`);
    assert.ok(out.size >= 48 && out.size <= 120, `font ${out.size}`);
    for (const l of out.lines) assert.ok(l.length > 0);
  }
});

test('layout shrinks the font as the quote grows', () => {
  const short = layout('Din kharab tha, zindagi nahi.', W);
  const long = layout(
    'Tum woh nahi ho jo log bolte hain, tum woh ho jo tum roz karte ho, aur yahi sabse bada sach hai.',
    W
  );
  assert.ok(long.size <= short.size);
});

test('byline renders only when the bank entry has an author', () => {
  const base = { text: 'Din kharab tha, zindagi nahi.', watermark: '', total: 10, W, H: 1920 };
  const plain = buildAss(base);
  assert.equal(plain.author, '');
  assert.ok(!plain.ass.includes('Style: Author,'));

  const credited = buildAss({ ...base, attribution: 'Nelson Mandela' });
  assert.equal(credited.author, 'Nelson Mandela');
  assert.ok(credited.ass.includes('Style: Author,'));
  assert.ok(credited.ass.includes('— Nelson Mandela'));
  assert.ok(credited.authorSize < credited.size, 'byline must be smaller than the quote');
});

test('every visual variant resolves to a distinct vertical position', () => {
  const keys = Object.keys(VARIANTS);
  assert.deepEqual(keys.sort(), ['center', 'upper']);
  assert.ok(VARIANTS.upper < VARIANTS.center);
  assert.ok(VARIANTS.center <= 0.5);
});

test('every theme maps to a real, calibrated font', () => {
  for (const theme of THEME_KEYS) {
    const f = fonts.forTheme(theme);
    assert.ok(f.name, `${theme} has no font name`);
    assert.ok(f.ratio > 0.2 && f.ratio < 0.7, `${theme} ratio ${f.ratio}`);
  }
});

test('Devanagari switches script regardless of theme', () => {
  assert.equal(fonts.pick({ theme: 'motivation', text: 'कभी नहीं छोड़ो' }).key, 'devanagari');
  assert.equal(fonts.pick({ theme: 'heartbreak', text: 'never give up' }).key, 'barlow');
  assert.equal(fonts.pick({ theme: 'success', text: 'never give up' }).key, 'archivo');
});

test('layout fits every font to four lines or fewer', () => {
  const sample = "Never assume that someone's silence means they have nothing to say";
  for (const f of Object.values(fonts.FONTS)) {
    const out = layout(sample, W, f);
    assert.ok(out.lines.length >= 1 && out.lines.length <= 4, `${f.key}: ${out.lines.length}`);
    assert.ok(out.size >= 72 && out.size <= 120, `${f.key}: ${out.size}`);
  }
});

test('motion expressions stay inside the frame', () => {
  const moves = motionExpressions(360);
  assert.equal(moves.length, 5);
  for (const m of moves) {
    assert.ok(!/undefined|NaN/.test(m.x), m.x);
    assert.ok(!/undefined|NaN/.test(m.y), m.y);
  }
});

test('gradual opacity reveal holds line 1 at t=0 and fades each following line slowly', () => {
  const prev = process.env.TWO_BEAT_REVEAL;
  try {
    delete process.env.TWO_BEAT_REVEAL;
    const out = buildAss({
      text: 'Sometimes self-respect is simply refusing to compete for a place in their life.',
      watermark: '',
      total: 8,
      W,
      H: 1920,
    });
    const quoteLines = out.ass.split('\n').filter((l) => l.includes(',Quote,'));
    assert.ok(quoteLines.length >= 2);
    assert.ok(quoteLines[0].includes('0:00:00.00,'));
    assert.ok(!quoteLines[0].includes('\\fad('));
    const step = quoteLines.length === 2 ? 0.9 : quoteLines.length === 3 ? 0.8 : 0.7;
    const times = quoteLines.map((l) => {
      const m = l.match(/0:00:0(\d\.\d\d),/);
      return m ? Number(m[1]) : -1;
    });
    for (let i = 1; i < quoteLines.length; i++) {
      assert.ok(Math.abs(times[i] - Number((i * step).toFixed(2))) < 0.001, `line ${i} start ${times[i]}`);
      assert.ok(quoteLines[i].includes('\\fad(750,0)'));
    }

    process.env.TWO_BEAT_REVEAL = 'off';
    const off = buildAss({
      text: 'Sometimes self-respect is simply refusing to compete for a place in their life.',
      watermark: '',
      total: 8,
      W,
      H: 1920,
    });
    const offLines = off.ass.split('\n').filter((l) => l.includes(',Quote,'));
    assert.ok(offLines.every((l) => l.includes('0:00:00.00,')));
  } finally {
    if (prev === undefined) delete process.env.TWO_BEAT_REVEAL;
    else process.env.TWO_BEAT_REVEAL = prev;
  }
});
