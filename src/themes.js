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
    queries: ['neon rain street', 'tokyo night reflection', 'car lights rain night', 'blue neon dark', 'wet city night'],
  },
  loneliness: {
    music: 'heartbreak',
    tone: 'being alone, silence, nights spent by yourself, feeling unseen',
    queries: ['empty subway night', 'neon corridor dark', 'night city bokeh', 'rain window neon', 'dark alley lights'],
  },
  letting_go: {
    music: 'heartbreak',
    tone: 'moving on, accepting an ending, releasing what you cannot keep',
    queries: ['highway night lights', 'purple neon sky', 'city skyline dusk', 'bridge lights night', 'car window night'],
  },
  self_respect: {
    music: 'growth',
    tone: 'knowing your worth, walking away, refusing to be treated cheaply',
    queries: ['neon silhouette dark', 'red light portrait', 'minimalist mirror dark', 'fashion night street', 'rim light silhouette'],
  },
  growth: {
    music: 'growth',
    tone: 'becoming better slowly, small daily gains, compounding effort',
    queries: ['modern architecture night', 'glass skyscraper lights', 'dark desk setup neon', 'geometric light shadow', 'urban neon glow'],
  },
  discipline: {
    music: 'growth',
    tone: 'doing it when nobody is watching, routine over mood, self control',
    queries: ['dark gym neon', 'night running city', 'minimalist concrete dark', 'late night laptop glow', 'boxing ring dark'],
  },
  ambition: {
    music: 'growth',
    tone: 'wanting more, hunger for a bigger life, the cost of a dream',
    queries: ['cyberpunk skyline night', 'penthouse window city', 'sports car night neon', 'downtown lights aerial', 'tower night fog'],
  },
  confidence: {
    music: 'motivation',
    tone: 'quiet self belief, no need to prove anything, owning your presence',
    queries: ['dramatic neon portrait', 'black suit night city', 'studio rim light', 'neon crosswalk night', 'shadow portrait dark'],
  },
  success: {
    music: 'motivation',
    tone: 'what winning actually costs, patience, the lonely part of the climb',
    queries: ['city aerial night', 'luxury dark interior', 'futuristic skyscraper', 'rooftop neon night', 'gold light trails'],
  },
  motivation: {
    music: 'motivation',
    tone: 'pushing through, refusing to quit, starting again after failure',
    queries: ['red neon dark', 'lightning city night', 'light trails highway', 'headlights night fog', 'neon wave abstract'],
  },
  life_lessons: {
    music: 'motivation',
    tone: 'hard truths learned late, hindsight, what experience teaches',
    queries: ['streetlights fog night', 'minimalist architecture shadow', 'clock neon dark', 'rainy neon reflection', 'subway motion blur'],
  },
  reality: {
    music: 'motivation',
    tone: 'how people actually behave, money and respect, unromantic truths',
    queries: ['neon crowd blur', 'train window night', 'city rain headlights', 'mirror neon reflection', 'dark urban street'],
  },
  friendship: {
    music: 'growth',
    tone: 'who stays, who leaves, loyalty between friends',
    queries: ['friends night neon', 'two silhouettes city', 'rooftop lights friends', 'night street walking', 'coffee shop night'],
  },
  emotional_intelligence: {
    music: 'growth',
    tone: 'reading people, staying calm, choosing your battles, empathy',
    queries: ['abstract neon dark', 'calm water reflection night', 'minimalist dark room', 'cyan light gradient', 'soft bokeh night'],
  },
  // Seasonal: only enters rotation inside the New Year window below, so these
  // lines never leak into July. Phase-aware selection keeps the arc: year-end
  // reflection -> the things left unsaid -> new-year truths.
  new_year: {
    music: 'growth',
    seasonal: true,
    tone: 'the year ending, the lies of January, time passing, starting again without ceremony',
    queries: ['neon fireworks night', 'midnight city skyline', 'sparkler dark bokeh', 'winter neon street', 'confetti dark lights'],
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
