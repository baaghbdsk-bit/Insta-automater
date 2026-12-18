'use strict';
/**
 * Curated quote bank.
 *
 * The bank is the source of truth for published lines: a plain JSON file in
 * assets/quotes, committed to git, so every line is reviewed and diffable.
 * The database only remembers which line was used last, so the picker can
 * avoid serving the same line twice in a row across GitHub Actions runs.
 *
 * Selection walks the approved lines of the chosen mood one by one, in file
 * order. A line is used once before the picker moves to the next; the whole
 * pool is exhausted before anything repeats. No rating filter or cooldown.
 */

const fs = require('node:fs');
const path = require('node:path');
const { paths } = require('./config');
const store = require('./db');
const { THEMES, MUSIC_MOODS, newYearPhase } = require('./themes');

const BANK_FILE = path.join(paths.root, 'assets', 'quotes', 'bank.json');
const HINGLISH_FILE = path.join(paths.root, 'assets', 'quotes', 'hinglish.json');
const USED_KIND = 'bank_quote';
const seqKind = (mood) => `bank_seq_${mood}`;
const hgSeqKind = (mood) => `bank_seq_hg_${mood}`;
const STRUCTURES = new Set(['reversal', 'observation', 'insight', 'visual', 'minimal']);
const STATUSES = new Set(['approved', 'held', 'retired']);

function load() {
  const raw = JSON.parse(fs.readFileSync(BANK_FILE, 'utf8'));
  if (!raw || !Array.isArray(raw.lines)) throw new Error('quote bank: missing lines array');
  return raw;
}

/** Return human-readable problems; empty array means the bank is healthy. */
function problems() {
  const out = [];
  let raw;
  try {
    raw = load();
  } catch (e) {
    return [String(e.message)];
  }
  const ids = new Map();
  const norms = new Map();
  for (const e of raw.lines) {
    const tag = e.id || '(no id)';
    if (!e.id || ids.has(e.id)) out.push(`${tag}: missing/duplicate id`);
    ids.set(e.id, true);

    const text = String(e.line || '');
    if (text.length < 18 || text.length > 220) out.push(`${tag}: ${text.length} chars (want 18-220)`);
    const norm = text.toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
    if (norms.has(norm)) out.push(`${tag}: duplicate of ${norms.get(norm)}`);
    norms.set(norm, tag);

    if (!MUSIC_MOODS.includes(e.mood)) out.push(`${tag}: unknown mood ${e.mood}`);
    if (!STRUCTURES.has(e.structure)) out.push(`${tag}: unknown structure ${e.structure}`);
    if (!STATUSES.has(e.status)) out.push(`${tag}: unknown status ${e.status}`);
    if (e.score !== null && e.score !== undefined && (!Number.isInteger(e.score) || e.score < 1 || e.score > 10)) {
      out.push(`${tag}: bad score`);
    }
    if (!Array.isArray(e.flags)) out.push(`${tag}: flags must be an array`);
  }
  return out;
}

function approved(mood) {
  return load().lines.filter((e) => e.status === 'approved' && (!mood || e.mood === mood));
}

/**
 * Eligible lines for a theme/mood at a point in time.
 * Seasonal themes only ever see their own lines, filtered to the active phase;
 * every other theme excludes seasonal lines so a December line cannot surface
 * in July. `now` exists for tests.
 */
function poolFor(theme, mood, now = new Date()) {
  const all = approved(mood);
  const def = THEMES[theme];
  if (def && def.seasonal) {
    // Never serve seasonal lines outside their window, even if a caller asks
    // for the theme by name: the caller falls back to generated lines instead.
    const phase = newYearPhase(now);
    if (!phase) return [];
    const themed = all.filter((e) => e.theme === theme);
    const phased = themed.filter((e) => e.phase === phase);
    const kind = seqKind(mood);
    const fresh = phased.filter((e) => !store.isAssetUsed(kind, e.id));
    // If a phase runs dry before its dates end, widen to the whole theme
    // rather than repeating a line or going silent.
    return fresh.length ? phased : themed;
  }
  return all.filter((e) => !(THEMES[e.theme] && THEMES[e.theme].seasonal));
}

/**
 * Next approved line for this theme/mood, tracked in used_assets.
 * pickAsset returns the first never-used line, then the least recently used
 * once the pool has been exhausted - so nothing repeats until every eligible
 * line has been published once.
 */
function _firstWord(text) {
  const m = String(text || '').trim().toLowerCase().match(/^[a-z0-9']+/);
  return m ? m[0] : '';
}

function pick(theme, mood, now = new Date()) {
  const pool = poolFor(theme, mood, now);
  if (!pool.length) return null;
  let candidates = pool;
  if (pool.length > 1) {
    const recentOpeners = new Set(
      store.recentPosts(3).map((p) => _firstWord(p.title)).filter(Boolean)
    );
    if (recentOpeners.size) {
      const varied = pool.filter((e) => !recentOpeners.has(_firstWord(e.line)));
      if (varied.length) candidates = varied;
    }
  }
  const id = store.pickAsset(seqKind(mood), candidates.map((e) => e.id));
  return candidates.find((e) => e.id === id) || null;
}

function markUsed(entry) {
  store.markAsset(USED_KIND, entry.id);
  store.markAsset(seqKind(entry.mood), entry.id);
}

function report() {
  const all = load().lines;
  const usage = new Map(store.assetUsage(USED_KIND).map((r) => [r.key, r.used_at]));
  const byStatus = {};
  const byMood = {};
  const seasonal = all.filter((e) => THEMES[e.theme] && THEMES[e.theme].seasonal);
  const byPhase = {};
  for (const e of seasonal) byPhase[e.phase || 'none'] = (byPhase[e.phase || 'none'] || 0) + 1;
  for (const e of all) {
    byStatus[e.status] = (byStatus[e.status] || 0) + 1;
    if (e.status === 'approved') byMood[e.mood] = (byMood[e.mood] || 0) + 1;
  }
  return {
    total: all.length,
    byStatus,
    byMood,
    used: all.filter((e) => usage.has(e.id)).length,
    selection: 'sequential',
    problems: problems(),
    seasonal: {
      theme: 'new_year',
      lines: seasonal.length,
      phase: newYearPhase(),
      byPhase,
    },
    held: all
      .filter((e) => e.status === 'held')
      .map((e) => {
        const why = e.flags.join(',') || (e.score != null && e.score <= 4 ? 'low score' : 'held');
        return `${e.id} [${e.score}] ${why} ${e.line.slice(0, 62)}`;
      }),
  };
}

function loadHinglish() {
  if (!fs.existsSync(HINGLISH_FILE)) return { lines: [] };
  const raw = JSON.parse(fs.readFileSync(HINGLISH_FILE, 'utf8'));
  return raw && Array.isArray(raw.lines) ? raw : { lines: [] };
}

/**
 * 50/50 English/Hinglish slot selector (IST):
 * - HINGLISH_MODE=off  -> always English
 * - HINGLISH_MODE=only -> always Hinglish
 * - default (auto)     -> ~17:30 IST = English, ~21:15 IST (19:00-05:59 IST) = Hinglish
 */
function shouldUseHinglish(now = new Date()) {
  const mode = String(process.env.HINGLISH_MODE || 'auto').trim().toLowerCase();
  if (mode === 'off' || mode === 'false' || mode === '0') return false;
  if (mode === 'only' || mode === 'hinglish') return true;
  const istHour = Number(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      hour12: false,
    }).format(now)
  );
  return istHour >= 19 || istHour < 6;
}

function pickHinglish(mood) {
  const all = loadHinglish().lines.filter((e) => e.status === 'approved');
  if (!all.length) return null;
  const matched = all.filter((e) => e.mood === mood);
  const pool = matched.length ? matched : all;
  const kind = hgSeqKind(matched.length ? mood : 'all');
  const id = store.pickAsset(kind, pool.map((e) => e.id));
  return pool.find((e) => e.id === id) || null;
}

function markUsedHinglish(entry) {
  store.markAsset(USED_KIND, entry.id);
  store.markAsset(hgSeqKind(entry.mood), entry.id);
}

module.exports = {
  load,
  loadHinglish,
  shouldUseHinglish,
  pickHinglish,
  markUsedHinglish,
  problems,
  approved,
  poolFor,
  pick,
  markUsed,
  report,
  BANK_FILE,
  HINGLISH_FILE,
};
