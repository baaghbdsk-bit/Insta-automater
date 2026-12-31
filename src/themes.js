'use strict';

/**
 * Content themes. Each theme maps to:
 *  - music:  which attitude pool the track comes from (heartbreak | growth |
 *            motivation), used by the curated picks in src/music-picks.js
 *  - queries: image search terms (broad on purpose; narrow queries return nothing)
 *  - tone:   guidance handed to the generator
 *
 * Adding a theme here is enough for the engine to start using it.
 */
const THEMES = {
  heartbreak: {
    music: 'heartbreak',
    tone: 'loss of love, the ache of someone leaving, missing a person',
    queries: ['rain on glass dark', 'dark ocean night calm', 'empty foggy road night', 'dim streetlight fog', 'moody dark sky'],
  },
  loneliness: {
    music: 'heartbreak',
    tone: 'being alone, silence, nights spent by yourself, feeling unseen',
    queries: ['lone streetlight fog', 'rain window dark minimal', 'empty corridor shadow', 'quiet dark room window', 'misty night forest'],
  },
  letting_go: {
    music: 'heartbreak',
    tone: 'moving on, accepting an ending, releasing what you cannot keep',
    queries: ['misty dark mountain', 'dusk ocean minimal dark', 'empty highway fog dusk', 'calm lake fog night', 'dark twilight clouds'],
  },
  self_respect: {
    music: 'growth',
    tone: 'knowing your worth, walking away, refusing to be treated cheaply',
    queries: ['dark minimalist shadow', 'silhouette fog minimal', 'minimalist concrete dark', 'dim architecture shadow', 'dark matte texture'],
  },
  growth: {
    music: 'growth',
    tone: 'becoming better slowly, small daily gains, compounding effort',
    queries: ['minimalist architecture shadow', 'sunrise fog mountain dark', 'dark desk minimal light', 'geometric shadow dark', 'misty pine trees dark'],
  },
  discipline: {
    music: 'growth',
    tone: 'doing it when nobody is watching, routine over mood, self control',
    queries: ['minimalist concrete shadow', 'early morning fog road', 'dark minimal stairs', 'shadow wall texture dark', 'empty quiet street dawn'],
  },
  ambition: {
    music: 'growth',
    tone: 'wanting more, hunger for a bigger life, the cost of a dream',
    queries: ['dark mountain peak fog', 'minimalist skyscraper fog', 'night horizon calm dark', 'dark glass reflection', 'moody tower clouds'],
  },
  confidence: {
    music: 'motivation',
    tone: 'quiet self belief, no need to prove anything, owning your presence',
    queries: ['dramatic shadow minimal', 'dark studio texture', 'silhouette window light', 'monochrome fog minimal', 'charcoal gradient dark'],
  },
  success: {
    music: 'motivation',
    tone: 'what winning actually costs, patience, the lonely part of the climb',
    queries: ['dark luxury minimal interior', 'calm skyline dusk fog', 'minimalist dark marble', 'misty ridge sunrise dark', 'subtle light dark room'],
  },
  motivation: {
    music: 'motivation',
    tone: 'pushing through, refusing to quit, starting again after failure',
    queries: ['storm clouds dark moody', 'empty road dawn fog', 'single light dark room', 'dark ocean waves moody', 'minimalist black texture'],
  },
  life_lessons: {
    music: 'motivation',
    tone: 'hard truths learned late, hindsight, what experience teaches',
    queries: ['streetlights fog night', 'minimalist shadow wall', 'rainy window quiet dark', 'misty bridge minimal', 'dark autumn fog trees'],
  },
  reality: {
    music: 'motivation',
    tone: 'how people actually behave, money and respect, unromantic truths',
    queries: ['dark urban fog minimal', 'empty train station night', 'wet asphalt light reflection', 'minimalist dark alley', 'monochrome shadow street'],
  },
  friendship: {
    music: 'growth',
    tone: 'who stays, who leaves, loyalty between friends',
    queries: ['two silhouettes fog dusk', 'quiet cafe window night', 'warm lamp dark room', 'bench fog park night', 'calm streetlamp evening'],
  },
  emotional_intelligence: {
    music: 'growth',
    tone: 'reading people, staying calm, choosing your battles, empathy',
    queries: ['calm dark water reflection', 'minimalist dark room', 'soft fog gradient dark', 'still lake twilight dark', 'abstract dark smoke'],
  },
  // Seasonal: only enters rotation inside the New Year window below, so these
  // lines never leak into July. Phase-aware selection keeps the arc: year-end
  // reflection -> the things left unsaid -> new-year truths.
  new_year: {
    music: 'growth',
    seasonal: true,
    tone: 'the year ending, the lies of January, time passing, starting again without ceremony',
    queries: ['midnight dark skyline fog', 'minimalist night sky stars', 'quiet winter fog night', 'warm spark dark bokeh', 'calm horizon dawn dark'],
  },
};

const THEME_KEYS = Object.keys(THEMES);
const MUSIC_MOODS = ['heartbreak', 'growth', 'motivation'];

const VISUAL_VARIANTS = ['center', 'upper'];

function themeFor(mood) {
  return THEME_KEYS.find((t) => THEMES[t].music === mood) || 'motivation';
}

/** Month/day in the channel timezone, independent of the runner's clock. */
function istMonthDay(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    month: 'numeric',
    day: 'numeric',
  }).formatToParts(now);
  const get = (type) => Number(parts.find((p) => p.type === type)?.value);
  return { month: get('month'), day: get('day') };
}

/**
 * New Year content window. Dec 8 -> Jan 3, split into three phases so the
 * rotation follows the calendar instead of dumping all 51 lines at once.
 */
function newYearPhase(now = new Date()) {
  const { month, day } = istMonthDay(now);
  if (month === 12 && day >= 8 && day <= 25) return 'build';
  if (month === 12 && day >= 26 && day <= 30) return 'unspoken';
  if ((month === 12 && day === 31) || (month === 1 && day <= 3)) return 'new_year';
  return null;
}

function inNewYearSeason(now = new Date()) {
  return newYearPhase(now) !== null;
}

module.exports = {
  THEMES,
  THEME_KEYS,
  MUSIC_MOODS,
  VISUAL_VARIANTS,
  themeFor,
  newYearPhase,
  inNewYearSeason,
};
