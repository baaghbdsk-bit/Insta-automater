'use strict';
/**
 * One autonomous execution: pick a theme, write a quote, find a photo, choose
 * music, render, validate, host, publish, record, clean up.
 *
 * Designed to be idempotent-ish: every guard exists so that a duplicated cron
 * trigger, a delayed runner or a mid-publish crash cannot produce a second post
 * for the same slot.
 */
const fs = require('node:fs');
const path = require('node:path');
const { config, paths, env } = require('./config');
const { log, slug } = require('./util');
const store = require('./db');
const lines = require('./lines');
const quoteBank = require('./quote-bank');
const library = require('./library');
const quotes = require('./quote');
const mix = require('./music-mix');
const insights = require('./insights');
const notify = require('./notify');
const host = require('./host');
const ig = require('./publish/instagram');
const audio = require('./audio');
const { publishVideo, normalise, firstLine, uploadMode } = require('./publish');
const yt = require('./publish/youtube');
const fb = require('./publish/facebook');
const { validateVideo } = require('./video');
const { THEMES, THEME_KEYS, VISUAL_VARIANTS, inNewYearSeason } = require('./themes');

// ---------------------------------------------------------------- guards

function killSwitchOn() {
  return String(env.KILL_SWITCH || '') === '1' || fs.existsSync(path.join(paths.data, 'KILL_SWITCH'));
}

function chooseTheme(explicit) {
  if (explicit && THEMES[explicit]) return explicit;

  const perf = store.themePerformance();
  const metricOf = (p) => (p ? (p.medianEngagement || p.medianReach || 0) : 0);
  const medians = Object.values(perf)
    .map(metricOf)
    .filter((n) => n > 0)
    .sort((a, b) => a - b);
  const baseline = medians.length ? medians[Math.floor(medians.length / 2)] : 0;

  const recent = store.recentPosts(10).map((p) => p.theme).filter(Boolean);
  const seasonal = inNewYearSeason();
  let best = null;

  for (const theme of THEME_KEYS) {
    // Seasonal themes stay out of rotation outside their window.
    if (THEMES[theme].seasonal && !seasonal) continue;

    let weight = 1;

    // Seasonal content should show up about once a day without monopolising
    // the page. The selection is winner-take-all, so weight ratios are potent:
    // 2.5x lands at roughly one New Year post per three, and the repetition
    // penalty below still keeps it from running back to back.
    if (THEMES[theme].seasonal) weight *= 1.4;

    // Nudge toward themes that historically drove higher reach + saves/shares,
    // without letting a single viral post permanently monopolise the page.
    if (!THEMES[theme].seasonal && baseline > 0 && perf[theme]) {
      weight *= Math.max(0.45, Math.min(2.4, metricOf(perf[theme]) / baseline));
    }
    // Strong penalty for repetition of the last few themes.
    const idx = recent.indexOf(theme);
    if (idx === 0) weight *= 0.1;
    else if (idx >= 0) weight *= 0.5;

    const score = weight * (0.55 + Math.random() * 0.9);
    if (!best || score > best.score) best = { theme, score };
  }

  log.info(
    `theme: ${best.theme} (${baseline > 0 ? `median reach baseline ${baseline}` : 'no insight data yet'})`
  );
  return best.theme;
}

function chooseVariant() {
  const recent = store
    .recentPosts(4)
    .map((p) => p.variant)
    .filter(Boolean);
  const pool = VISUAL_VARIANTS.filter((v) => !recent.includes(v));
  const list = pool.length ? pool : VISUAL_VARIANTS;
  return list[Math.floor(Math.random() * list.length)];
}

function randomDuration() {
  // 7.5–8.5s: higher completion % and faster seamless loops while staying readable (validator floor is 7.0s).
  return Number((7.5 + Math.random() * 1.0).toFixed(1));
}

// ---------------------------------------------------------------- reconcile

/**
 * A row left in 'publishing' means a previous execution died between the
 * media_publish call and the DB write. Ask Instagram what is actually live
 * before writing the row off, so a successful publish is never repeated.
 */
async function reconcileStale() {
  const stale = store.stalePublishing(0);
  if (!stale.length) return { checked: 0, recovered: 0, deferred: 0, failed: 0, blocked: false };

  const accounts = ig.configuredAccounts();

  // Fetch recent media for each account
  const recentByAccount = {};
  let anyRecentMissing = false;
  for (const acct of accounts) {
    try {
      recentByAccount[acct] = await ig.recentMedia(25, acct);
    } catch (e) {
      log.warn(`reconcile: cannot read recent media for account ${acct} (${String(e.message).slice(0, 120)})`);
      recentByAccount[acct] = null;
      anyRecentMissing = true;
    }
  }

  // If we can't see any account, defer everything
  if (anyRecentMissing && Object.values(recentByAccount).every(v => v === null)) {
    log.warn(`reconcile: ${stale.length} row(s) still unresolved, deferring to the next run`);
    return { checked: 0, recovered: 0, deferred: stale.length, failed: 0, blocked: true };
  }

  let recovered = 0;
  let deferred = 0;
  let failed = 0;

  for (const row of stale) {
    let rowDeferred = false;
    let rowFailed = false;
    const mine = normalise(firstLine(row.caption_text));
    const createdMs = Date.parse(row.created_at || '');
    const ageMinutes = Number.isFinite(createdMs) ? (Date.now() - createdMs) / 60_000 : Infinity;
    const staleExpired = ageMinutes >= 120;

    for (const acct of accounts) {
      const suffix = acct === 0 ? '' : `_${acct + 1}`;
      const igCol = `ig_id${suffix}`;
      const permalinkCol = `permalink${suffix}`;
      const creationCol = `creation_id${suffix}`;

      // Skip if already published for this account
      if (row[igCol]) continue;

      const recent = recentByAccount[acct];
      if (!recent) { rowDeferred = true; continue; }

      const hit = recent.find((m) => normalise(firstLine(m.caption)) === mine);

      // Case 1: already live on this account
      if (hit) {
        const upd = {};
        upd[igCol] = hit.id;
        upd[permalinkCol] = hit.permalink || null;
        store.updatePost(row.id, upd);
        recovered++;
        log.ok(`reconcile: post #${row.id} acct ${acct} was actually live as ${hit.id}`);
        continue;
      }

      // Case 2: container id known
      const creationId = row[creationCol];
      if (creationId) {
        let status = null;
        try {
          status = await ig.containerStatus(creationId);
        } catch (e) {
          log.warn(`reconcile: container status failed for #${row.id} acct ${acct} (${String(e.message).slice(0, 120)})`);
        }

        const code = status && status.code ? String(status.code).toUpperCase() : '';

        if (code === 'PUBLISHED') {
          if (staleExpired) {
            log.warn(`reconcile: post #${row.id} acct ${acct} container ${creationId} PUBLISHED after ${Math.round(ageMinutes)}m without media match, skipping`);
            store.updatePost(row.id, { [creationCol]: null });
            continue;
          }
          rowDeferred = true;
          log.warn(`reconcile: post #${row.id} acct ${acct} container ${creationId} is PUBLISHED but media not listed, deferring`);
          continue;
        }
        if (code === 'FINISHED') {
          try {
            const mediaId = await ig.publishContainer(creationId, acct);
            let permalink = '';
            try {
              const info = await ig.mediaInfo(mediaId, acct);
              permalink = info.permalink || '';
            } catch (e) {
              log.warn(`ig: published but permalink lookup failed (${String(e.message).slice(0, 120)})`);
            }
            const upd = {};
            upd[igCol] = mediaId;
            upd[permalinkCol] = permalink || null;
            store.updatePost(row.id, upd);
            recovered++;
            log.ok(`reconcile: post #${row.id} acct ${acct} recovered via container ${creationId} -> ${mediaId}`);
            continue;
          } catch (e) {
            log.warn(`reconcile: could not publish recovered container for #${row.id} acct ${acct} (${String(e.message).slice(0, 120)})`);
            if (e && e.uncertain) { rowDeferred = true; continue; }
            rowFailed = true;
            continue;
          }
        }
        if (code === 'IN_PROGRESS') {
          if (staleExpired) {
            log.warn(`reconcile: post #${row.id} acct ${acct} container still IN_PROGRESS after ${Math.round(ageMinutes)}m, expiring`);
            store.updatePost(row.id, { [creationCol]: null });
            continue;
          }
          rowDeferred = true;
          log.warn(`reconcile: post #${row.id} acct ${acct} container still IN_PROGRESS, deferring`);
          continue;
        }
        if (code === 'ERROR' || code === 'EXPIRED' || code === '') {
          // Don't fail the whole row, just this account
          log.warn(`reconcile: post #${row.id} acct ${acct} container ${code || 'unknown'}, skipping`);
          store.updatePost(row.id, { [creationCol]: null });
          continue;
        }
        // Unknown status
        if (staleExpired) {
          log.warn(`reconcile: post #${row.id} acct ${acct} container status ${code} after ${Math.round(ageMinutes)}m, expiring`);
          store.updatePost(row.id, { [creationCol]: null });
          continue;
        }
        rowDeferred = true;
        log.warn(`reconcile: post #${row.id} acct ${acct} container status ${code} not understood, deferring`);
        continue;
      }

      // Case 3: no container id and no matching media
      log.warn(`reconcile: post #${row.id} acct ${acct} no container, not found on Instagram`);
    }

    // Determine overall row status
    if (rowDeferred) {
      deferred++;
    } else if (rowFailed) {
      // Only mark failed if primary account failed
      const primaryIgId = row.ig_id;
      if (!primaryIgId) {
        store.updatePost(row.id, { status: 'failed', error: 'execution interrupted during publish; no matching media on Instagram' });
        failed++;
        log.warn(`reconcile: post #${row.id} marked failed`);
      }
    } else {
      // All accounts handled. Check if all configured accounts are now published.
      const updatedRow = store.db.prepare('SELECT * FROM posts WHERE id = ?').get(row.id);
      const allPublished = accounts.every(acct => {
        const suffix = acct === 0 ? '' : `_${acct + 1}`;
        const igCol = `ig_id${suffix}`;
        return !!updatedRow[igCol];
      });
      if (allPublished && updatedRow.status !== 'published') {
        store.updatePost(row.id, { status: 'published' });
        log.ok(`reconcile: post #${row.id} all accounts published, marked published`);
      } else if (!allPublished) {
        const currentRow = store.db.prepare('SELECT status FROM posts WHERE id = ?').get(row.id);
        if (currentRow && (currentRow.status === 'publishing' || currentRow.status === 'partial')) {
          store.updatePost(row.id, { status: 'partial' });
        }
      }
    }
  }

  const blocked = deferred > 0;
  return { checked: stale.length, recovered, deferred, failed, blocked };
}

async function tokenHealth() {
  if (!env.FB_APP_ID || !env.FB_APP_SECRET) return null;
  try {
    const d = await ig.debugToken();
    if (!d) return null;
    const deadline = d.expires_at && d.expires_at > 0 ? d.expires_at : d.data_access_expires_at;
    const daysLeft = deadline ? Math.floor((deadline * 1000 - Date.now()) / 86_400_000) : null;
    return { daysLeft, deadline: deadline ? new Date(deadline * 1000).toISOString() : null, scopes: d.scopes || [] };
  } catch (e) {
    log.warn(`token: debug_token failed (${String(e.message).slice(0, 120)})`);
    return null;
  }
}

async function preflight({ dryRun }) {
  const accounts = ig.configuredAccounts();
  if (!accounts.length) throw new Error('No Instagram accounts configured (IG_USER_ID / IG_ACCESS_TOKEN missing)');

  const mes = [];
  for (const acct of accounts) {
    try {
      const me = await ig.preflight(acct);
      mes.push(me);
      log.ok(`ig: account ${acct} authenticated as @${me.username || me.id}`);
    } catch (e) {
      if (e instanceof ig.IgError && e.authProblem) {
        throw new Error(
          `Instagram authorization expired or was revoked for account ${acct}. Re-authorize and update the IG_ACCESS_TOKEN secret. (${e.message})`
        );
      }
      throw e;
    }
  }

  if (!dryRun && uploadMode() === 'url' && !host.isConfigured()) {
    throw new Error(`R2 hosting is not configured, missing: ${host.missing().join(', ')}`);
  }
  if (!dryRun) {
    log.info(`upload: ${uploadMode()}${uploadMode() === 'url' ? ' (R2)' : ' (resumable, no hosting)'}`);
  }

  if (!dryRun) {
    try {
      const limit = await ig.publishingLimit();
      if (limit.usage >= 45) {
        log.warn(`ig: publishing quota almost used (${limit.usage})`);
      } else {
        log.info(`ig: publishing quota used ${limit.usage}`);
      }
    } catch (e) {
      log.warn(`ig: quota check failed (${String(e.message).slice(0, 120)})`);
    }
  }

  return mes[0] || { username: 'multi-account' };
}

// ----------------------------------------------------------------- build

const ACCOUNTS_BANK_FILE = path.join(paths.root, 'assets', 'quotes', 'accounts.json');

function pickAccountLane(acct) {
  try {
    if (!fs.existsSync(ACCOUNTS_BANK_FILE)) return null;
    const raw = JSON.parse(fs.readFileSync(ACCOUNTS_BANK_FILE, 'utf8'));
    const cfg = raw?.accounts?.[String(acct)];
    if (!cfg || !Array.isArray(cfg.lines) || !cfg.lines.length) return null;
    const kind = `acct_seq_${acct}`;
    const id = store.pickAsset(kind, cfg.lines.map((l) => l.id));
    const entry = cfg.lines.find((l) => l.id === id) || cfg.lines[0];
    if (!entry) return null;
    store.markAsset(kind, entry.id);
    return {
      line: entry.line,
      hook: entry.hook || '',
      theme: cfg.theme || 'reality',
      mood: cfg.mood || 'motivation',
      hashtags: Array.isArray(cfg.hashtags) ? cfg.hashtags : [],
      engine: `acct-${cfg.lane || acct}`,
      bankId: entry.id,
    };
  } catch (e) {
    log.warn(`account ${acct}: lane bank load failed (${String(e.message || e).slice(0, 100)})`);
    return null;
  }
}

async function buildPost({ theme, slot = '', recordDb = true, outSuffix = '', accountOverride = null }) {
  const picked = accountOverride
    ? {
        theme: accountOverride.theme,
        mood: accountOverride.mood,
        line: accountOverride.line,
        author: null,
        engine: accountOverride.engine,
        bankId: accountOverride.bankId,
      }
    : await lines.compose(theme, { allowHinglish: false });
  const meta = lines.themeMeta(picked.theme);
  const variant = chooseVariant();
  const duration = randomDuration();

  log.step(`building${outSuffix ? ` (${outSuffix})` : ''}: ${meta.theme} / ${variant} / ${duration}s`);
  log.info(`line (${picked.engine}): ${picked.line}`);

  const postId = recordDb
    ? store.insertPost({
        status: 'building',
        theme: meta.theme,
        variant,
        title: picked.line,
        scriptJson: { theme: meta.theme, mood: meta.mood, engine: picked.engine, slot },
      })
    : null;

  try {
    const photo = await library.ensurePhoto({
      mood: meta.mood,
      theme: meta.theme,
      queries: meta.queries,
      preferLocal: String(env.PHOTO_FROM_LOCAL || '') === '1',
    });
    let track = null;
    let musicStart;
    let customTrack = false;

    // User-supplied tracks (assets/music/custom) win over the catalogue. They
    // are used exactly as supplied: no native attach, no download, and both
    // platforms hear the same file.
    const custom = audio.pickCustom(meta.mood);
    if (custom) {
      track = custom;
      customTrack = true;
      log.ok(`music: custom ${path.basename(custom)}`);
    }

    // Native audio is an Instagram-only capability. To keep both platforms on
    // the same song, the track Meta exposes for download is muxed into the
    // render (YouTube plays it) while IG gets the licensed version natively.
    let nativeAudio = null;
    if (!track && audio.enabled()) {
      try {
        nativeAudio = await audio.pickAudio({ mood: meta.mood, theme: meta.theme });
        log.ok(`audio: ${audio.describe(nativeAudio)} id=${nativeAudio.audioId}`);
        track = await audio.downloadTrack(nativeAudio);
        musicStart = 0;
      } catch (e) {
        log.warn(`audio: native pick failed, embedded music only (${String(e.message).slice(0, 140)})`);
        nativeAudio = null;
        track = null;
      }
    }

    if (!track) track = library.pickTrack(meta.mood);

    // Non-native tracks (custom, local bed): start where the music actually
    // starts. Front-loaded hooks stay at 0, slow swells are skipped by energy
    // rather than by silence, so the first frame is never near-silent.
    if (musicStart === undefined || musicStart === null) {
      musicStart = await mix.pickStart(track);
    }

    const stamp = new Date().toISOString().slice(0, 10);
    const tagId = postId || `${Date.now()}${outSuffix ? `-${outSuffix}` : ''}`;
    const outPath = path.join(paths.output, `${stamp}-${meta.theme}-${tagId}-${slug(picked.line, 24)}.mp4`);

    const render = await quotes.renderQuote({
      image: photo.path,
      text: picked.line,
      mood: meta.mood,
      theme: meta.theme,
      music: track,
      musicStart,
      outPath,
      duration,
      variant,
      watermark: true,
      attribution: picked.author || '',
    });

    const check = await validateVideo(outPath);
    if (!check.ok) {
      throw new Error(`rendered video failed validation: ${check.reasons.join('; ')}`);
    }
    log.ok(
      `validated: ${check.info.duration.toFixed(1)}s ${check.info.width}x${check.info.height} ` +
        `${(check.info.bytes / 1048576).toFixed(1)} MB`
    );

    const customName = customTrack
      ? path.basename(track, path.extname(track)).replace(/[-_]+/g, ' ')
      : '';
    // Original sounds are another creator's upload: the title already names the
    // song, so the handle is left out of the caption.
    const creditArtist =
      nativeAudio && nativeAudio.audioType === 'music' && nativeAudio.artist
        ? ` — ${nativeAudio.artist}`
        : '';
    const credit = nativeAudio
      ? `Music: ${nativeAudio.title}${creditArtist}`
      : customTrack
        ? `Music: ${customName}`
        : config.music.creditInCaption
          ? library.MUSIC_CREDIT
          : '';

    const cap = accountOverride && !accountOverride.buildCaption
      ? {
          caption: [
            picked.line,
            accountOverride.hook || '',
            (accountOverride.hashtags || []).join(' '),
            credit || '',
          ]
            .filter(Boolean)
            .join('\n\n')
            .slice(0, 2200),
          hook: accountOverride.hook || '',
          hashtags: accountOverride.hashtags || [],
        }
      : await lines.buildCaption({
          theme: meta.theme,
          mood: meta.mood,
          line: picked.line,
          credit,
          engine: picked.engine,
        });
    // Same caption without the music line, so the YouTube description can carry
    // the credit for the track YouTube actually plays.
    const captionBase =
      credit && cap.caption.endsWith(credit)
        ? cap.caption.slice(0, -credit.length).trim()
        : cap.caption;

    if (recordDb && postId) {
      store.updatePost(postId, {
        status: 'built',
        video_path: outPath,
        caption_text: cap.caption,
        bg_path: photo.path,
        music_path: track,
        script_json: JSON.stringify({
          theme: meta.theme,
          mood: meta.mood,
          engine: picked.engine,
          slot,
          variant,
          duration: render.total,
          music: track,
          musicStart: render.offset,
          customMusic: customTrack,
          nativeAudio: nativeAudio
            ? {
                audio_id: nativeAudio.audioId,
                title: nativeAudio.title,
                artist: nativeAudio.artist,
                audio_type: nativeAudio.audioType,
                query: nativeAudio.query,
                trending: nativeAudio.trending,
                energy: nativeAudio.energy,
              }
            : null,
        }),
      });
    }

    return {
      postId,
      outPath,
      caption: cap.caption,
      captionBase,
      hashtags: cap.hashtags,
      theme: meta.theme,
      mood: meta.mood,
      line: picked.line,
      engine: picked.engine,
      variant,
      motion: render.motion,
      duration: render.total,
      photo,
      track,
      nativeAudio,
      bytes: check.info.bytes,
    };
  } catch (e) {
    if (recordDb && postId) {
      store.updatePost(postId, { status: 'failed', error: String(e.message).slice(0, 900) });
    }
    throw e;
  }
}

/**
 * YouTube needs its own audio. The Data API has no field for attaching a track
 * from the Audio Library, and a baked-in commercial song is claimed the moment
 * it uploads. So the render keeps the real song for Instagram and Facebook, and
 * YouTube gets a second MP4 whose audio stream is swapped for a claim-free bed.
 *
 * Returns { videoPath, description, note }. videoPath is the Instagram render
 * when YT_AUDIO_MODE=same, or when the repo holds no safe track.
 */
async function prepareYtAudio(built) {
  const mode = String(env.YT_AUDIO_MODE || 'library').toLowerCase();
  if (mode === 'same') {
    return { videoPath: built.outPath, description: built.caption, note: 'same mix as Instagram' };
  }

  const safe = library.pickYtTrack(built.mood);
  if (!safe) {
    return {
      videoPath: built.outPath,
      description: built.caption,
      note: 'no claim-free track in assets/music — uploaded the Instagram mix',
    };
  }

  const start = await mix.pickStart(safe.path);
  const videoPath = path.join(paths.tmp, `yt-${built.postId}.mp4`);
  await quotes.retrackVideo({
    video: built.outPath,
    music: safe.path,
    outPath: videoPath,
    musicStart: start,
    duration: built.duration,
  });

  const check = await validateVideo(videoPath);
  if (!check.ok) throw new Error(`youtube variant invalid: ${check.reasons.join('; ')}`);

  return {
    videoPath,
    description: [built.captionBase, safe.credit].filter(Boolean).join('\n\n'),
    note: `${safe.source}: ${path.basename(safe.path)} @ ${start}s`,
  };
}

// ------------------------------------------------------------------- main

function shouldSkipYoutube(now = new Date()) {
  if (String(env.YT_ONCE_DAILY || '0') !== '1') return null;
  const doneYtToday = store.db
    .prepare(
      `SELECT COUNT(*) AS n FROM posts WHERE yt_id IS NOT NULL AND COALESCE(published_at, created_at) >= ?`
    )
    .get(store.startOfToday());
  if (doneYtToday && Number(doneYtToday.n) >= 1) {
    return 'skipped: daily YouTube cap (1/day) already reached';
  }
  const istHour = Number(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      hour12: false,
    }).format(now)
  );
  if (istHour >= 19 || istHour < 6) {
    return 'skipped: YT_ONCE_DAILY runs on 5:20 PM IST slot only';
  }
  return null;
}

async function run({ slot = '', theme = '', dryRun = false, force = false } = {}) {
  const runId = store.startRun(slot);
  const startedAt = new Date();
  const result = {
    ok: false,
    status: 'failed',
    slot,
    dryRun,
    postId: null,
    mediaId: null,
    permalink: null,
    theme: null,
    line: null,
    error: null,
    notes: [],
  };

  try {
    if (killSwitchOn()) {
      result.status = 'skipped';
      result.ok = true;
      result.notes.push('KILL_SWITCH is present; nothing was done');
      log.warn(result.notes[0]);
      store.finishRun(runId, { status: 'skipped' });
      return result;
    }

    const me = await preflight({ dryRun });
    result.notes.push(`account @${me.username || me.id}`);

    const token = await tokenHealth();
    if (token && token.daysLeft !== null) {
      if (token.daysLeft <= 0) {
        throw new Error(
          `Instagram data-access token expired on ${token.deadline}. Re-authorize before the next run.`
        );
      }
      result.notes.push(`token valid for ${token.daysLeft} more day(s) (until ${token.deadline})`);
      if (token.daysLeft <= 21) {
        notify.warn(
          `Instagram token expires in ${token.daysLeft} day(s) (${token.deadline}). Re-authorize and update IG_ACCESS_TOKEN.`
        );
      }
    }

    // -------- duplicate / cadence guards
    const reconciled = await reconcileStale();
    if (reconciled.checked) {
      result.notes.push(
        `reconciled ${reconciled.checked} interrupted publish(es): ${reconciled.recovered} recovered, ${reconciled.failed || 0} failed, ${reconciled.deferred || 0} deferred`
      );
    }
    if (reconciled.blocked) {
      result.status = 'skipped';
      result.ok = true;
      result.notes.push('publishing state still unresolved; refusing to publish another reel');
      log.warn(result.notes[result.notes.length - 1]);
      store.finishRun(runId, { status: 'skipped', postId: result.postId });
      return result;
    }

    if (!dryRun) {
      const maxPerDay = Number(config.schedule.maxPerDay) || 4;
      const doneToday = store.countPublishedToday();
      if (doneToday >= maxPerDay) {
        result.status = 'skipped';
        result.ok = true;
        result.notes.push(`daily cap reached (${doneToday}/${maxPerDay})`);
        log.info(result.notes[result.notes.length - 1]);
        store.finishRun(runId, { status: 'skipped' });
        return result;
      }

      const minGap = Number(config.schedule.minGapMinutes) || 120;
      const last = store.lastPublishedAt();
      if (last) {
        const gap = (Date.now() - new Date(last).getTime()) / 60_000;
        if (gap < minGap) {
          result.status = 'skipped';
          result.ok = true;
          result.notes.push(
            `last post was ${Math.round(gap)} min ago (minimum gap ${minGap} min)`
          );
          log.info(result.notes[result.notes.length - 1]);
          store.finishRun(runId, { status: 'skipped' });
          return result;
        }
      }
    }

    // -------- insight refresh feeds theme weighting
    try {
      const ins = await insights.collectRecent({ limit: 8, minAgeHours: 6 });
      if (ins.updated) result.notes.push(`refreshed insights for ${ins.updated} post(s)`);
    } catch (e) {
      log.warn(`insights: skipped (${String(e.message).slice(0, 120)})`);
    }

    // -------- build
    const chosen = chooseTheme(theme);
    const built = await buildPost({ theme: chosen, slot });
    result.postId = built.postId;
    result.theme = built.theme;
    result.line = built.line;
    result.notes.push(`line engine: ${built.engine}, variant: ${built.variant}, ${built.duration}s`);
    result.notes.push(`photo: ${built.photo.provider} [${built.photo.license}]`);
    if (built.nativeAudio) result.notes.push(`audio: ${audio.describe(built.nativeAudio)}`);

    const accounts = ig.configuredAccounts();
    store.updatePost(built.postId, { status: dryRun ? 'built' : 'publishing' });

    if (dryRun) {
      result.ok = true;
      result.status = 'dry-run';
      result.notes.push(`dry run: video at ${built.outPath}`);
      store.finishRun(runId, { status: 'dry-run', postId: built.postId });
      return result;
    }

    // -------- publish to all configured accounts
    const results = [];
    let anySuccess = false;
    let allSuccess = true;

    const ACCOUNT_PROMPTS = [
      '',
      'Agree or nah?',
      '',
    ];

    const staggerOn = !dryRun && String(env.ACCOUNT_STAGGER || '1') !== '0';

    for (const acct of accounts) {
      if (acct > 0 && staggerOn) {
        const waitSec = 300 + Math.floor(Math.random() * 181); // 5-8 min random gap
        log.info(`account ${acct}: staggering publish by ${Math.round(waitSec / 60 * 10) / 10} min`);
        await new Promise((resolve) => setTimeout(resolve, waitSec * 1000));
      }
      const suffix = acct === 0 ? '' : `_${acct + 1}`;
      const creationCol = `creation_id${suffix}`;
      let acctBuilt = built;
      let isExtraRender = false;

      if (acct > 0) {
        try {
          const lane = pickAccountLane(acct);
          acctBuilt = await buildPost({
            theme: lane ? lane.theme : chooseTheme(theme),
            slot,
            recordDb: false,
            outSuffix: `acct${acct}`,
            accountOverride: lane,
          });
          isExtraRender = true;
        } catch (renderErr) {
          log.warn(`account ${acct}: separate render failed (${String(renderErr.message || renderErr).slice(0, 120)}), falling back to primary video`);
          acctBuilt = built;
        }
      } else if (acct === 0 && quoteBank.shouldUseHinglish()) {
        // Keep `built` (and YouTube Shorts) strictly English; render a separate
        // Hinglish Reel for Instagram account 0 (+ linked Facebook Page) only.
        try {
          const mood = lines.themeMeta(built.theme).mood;
          const hg = quoteBank.pickHinglish(mood);
          if (hg) {
            acctBuilt = await buildPost({
              theme: hg.theme || built.theme,
              slot,
              recordDb: false,
              outSuffix: 'acct0-hg',
              accountOverride: {
                line: hg.line,
                theme: hg.theme || built.theme,
                mood: hg.mood || mood,
                engine: 'bank-hinglish',
                bankId: hg.id,
                buildCaption: true,
              },
            });
            quoteBank.markUsedHinglish(hg);
            isExtraRender = true;
            result.notes.push(`account 0 hinglish (${hg.id}): ${hg.line}`);
            log.ok(`account 0: rendered Hinglish Reel (${hg.id}) — YouTube stays English`);
          }
        } catch (hgErr) {
          log.warn(`account 0: Hinglish render failed (${String(hgErr.message || hgErr).slice(0, 120)}), falling back to English video`);
          acctBuilt = built;
        }
      }

      // Put any account prompt AFTER the quote so line 1 is always the unique quote
      // (prefixing it caused findDuplicate to block every post after the first one).
      const extraPrompt = ACCOUNT_PROMPTS[acct] || '';
      const acctCaption = extraPrompt && !acctBuilt.caption.includes(extraPrompt)
        ? `${acctBuilt.caption}\n\n${extraPrompt}`
        : acctBuilt.caption;

      let published;
      let igDuplicate = false;
      try {
        published = await publishVideo({
          postId: built.postId,
          videoPath: acctBuilt.outPath,
          caption: acctCaption,
          account: acct,
          audioTrack: acctBuilt.nativeAudio,
          onContainer: (creationId) => store.updatePost(built.postId, { [creationCol]: creationId }),
        });
        results.push({ acct, ok: true, mediaId: published.mediaId, permalink: published.permalink, creationId: published.creationId });
        anySuccess = true;
        log.ok(`account ${acct}: published ${published.mediaId}`);
        // Auto first comment (non-fatal: skips cleanly if token lacks comment scope)
        try {
          const isHg = acctBuilt.engine === 'bank-hinglish';
          const firstMsg = (built.hook && built.hook.includes('?'))
            ? built.hook.slice(0, 180)
            : (isHg ? 'Sach batana, agree karte ho ya alag sochte ho?' : 'Agree or disagree?');
          const cid = await ig.postComment({ mediaId: published.mediaId, message: firstMsg, account: acct });
          if (cid) log.ok(`account ${acct}: posted first comment ${cid}`);
        } catch (ce) {
          log.warn(`account ${acct}: first comment skipped (${String(ce.message || ce).slice(0, 120)})`);
        }
      } catch (e) {
        igDuplicate = /identical opening line|refusing to publish/i.test(String((e && e.message) || e));
        if (e && e.uncertain) {
          const pubFields = { status: 'publishing', error: String(e.message || e).slice(0, 900) };
          if (e.creationId) pubFields[creationCol] = e.creationId;
          store.updatePost(built.postId, pubFields);
        } else {
          store.updatePost(built.postId, { error: String(e.message || e).slice(0, 900) });
        }
        results.push({ acct, ok: false, error: String(e.message || e).slice(0, 300) });
        allSuccess = false;
        log.warn(`account ${acct}: failed (${String(e.message || e).slice(0, 120)})`);
      }

      // -------- Facebook Page Reel per account (additive cross-post, never fails IG/YT)
      try {
        if (!igDuplicate && fb.enabled() && fb.isConfigured(acct) && !dryRun) {
          try {
            const fbResult = await fb.publishReel({
              videoPath: acctBuilt.outPath,
              description: acctCaption,
              title: acctBuilt.line,
              account: acct,
            });
            store.updatePost(built.postId, { [`fb_id${suffix}`]: fbResult.videoId, [`fb_error${suffix}`]: null });
            result.notes.push(`facebook acct ${acct}: ${fbResult.url}`);
            log.ok(`facebook (acct ${acct}): published Page Reel ${fbResult.videoId}`);
          } catch (fbErr) {
            const msg = String(fbErr.message || fbErr).slice(0, 900);
            store.updatePost(built.postId, { [`fb_error${suffix}`]: msg });
            notify.warn(`facebook acct ${acct}: cross-post failed for post #${built.postId}: ${msg}`);
            result.notes.push(`facebook acct ${acct}: failed - ${msg.slice(0, 120)}`);
          }
        } else if (!dryRun && !fb.isConfigured(acct)) {
          result.notes.push(
            `facebook acct ${acct}: ${fb.enabled() ? `not configured (FB_PAGE_ID${suffix}/FB_PAGE_TOKEN${suffix} missing)` : 'disabled'}`
          );
        }
      } finally {
        if (isExtraRender && acctBuilt.outPath && acctBuilt.outPath !== built.outPath) {
          try { fs.rmSync(acctBuilt.outPath, { force: true }); } catch {}
        }
      }
    }

    // Record results
    const updateFields = { published_at: new Date().toISOString() };
    for (const r of results) {
      if (!r.ok) continue;
      const suffix = r.acct === 0 ? '' : `_${r.acct + 1}`;
      const igCol = `ig_id${suffix}`;
      const permalinkCol = `permalink${suffix}`;
      updateFields[igCol] = r.mediaId;
      updateFields[permalinkCol] = r.permalink || null;
      if (r.creationId) updateFields[`creation_id${suffix}`] = r.creationId;
    }

    if (allSuccess) {
      updateFields.status = 'published';
    } else if (anySuccess) {
      updateFields.status = 'partial';
    } else {
      updateFields.status = 'failed';
    }

    try {
      store.updatePost(built.postId, updateFields);
    } catch (e) {
      store.updatePost(built.postId, {
        status: 'publishing',
        error: `published but DB write failed: ${String(e.message).slice(0, 300)}`,
      });
      log.error(`run: DB update failed; will reconcile next run`);
    }

    if (anySuccess) {
      result.ok = true;
      result.status = allSuccess ? 'published' : 'partial';
      const primary = results.find(r => r.acct === 0);
      result.mediaId = primary?.mediaId || results[0]?.mediaId;
      result.permalink = primary?.permalink || results[0]?.permalink;
      result.notes.push(`published to ${results.filter(r => r.ok).length}/${accounts.length} account(s)`);
      for (const r of results) {
        if (r.ok) result.notes.push(`  acct ${r.acct}: ${r.mediaId}`);
      }
    } else {
      const igErrSummary = results.map(r => `acct ${r.acct}: ${r.error}`).join('; ');
      result.notes.push(`instagram: all accounts failed (${igErrSummary.slice(0, 180)})`);
      notify.error(`instagram: all accounts failed for post #${built.postId}: ${igErrSummary.slice(0, 300)}`);
    }

    // -------- YouTube Shorts (runs even if Instagram failed, unless every IG account rejected as duplicate)
    let ytPublished = false;
    const allIgDuplicate = results.length > 0
      && !anySuccess
      && results.every(r => /identical opening line|refusing to publish/i.test(String(r.error || '')));
    const ytSkipReason = allIgDuplicate ? 'skipped: duplicate quote rejected by all IG accounts' : shouldSkipYoutube();
    if (ytSkipReason && !dryRun) {
      log.info(`youtube: ${ytSkipReason}`);
      store.updatePost(built.postId, { yt_error: ytSkipReason });
      result.notes.push(`youtube: ${ytSkipReason}`);
    } else if (yt.isConfigured() && !dryRun) {
      let ytAudio = null;
      try {
        ytAudio = await prepareYtAudio(built);
        log.info(`youtube: audio ${ytAudio.note}`);
        const ytResult = await yt.publishShort({
          videoPath: ytAudio.videoPath,
          title: built.line,
          description: ytAudio.description,
          tags: built.hashtags || [],
        });
        store.updatePost(built.postId, { yt_id: ytResult.videoId, yt_error: null });
        result.notes.push(`youtube: ${ytResult.url}`, `  audio: ${ytAudio.note}`);
        log.ok(`youtube: published Short ${ytResult.videoId}`);
        ytPublished = true;
      } catch (e) {
        const msg = String(e.message || e).slice(0, 900);
        // The run still succeeds if IG/another platform succeeded, but make the
        // failure impossible to miss: DB column + annotation + webhook.
        store.updatePost(built.postId, { yt_error: msg });
        notify.error(`youtube: publish failed for post #${built.postId}: ${msg}`);
        result.notes.push(`youtube: failed - ${msg.slice(0, 120)}`);
      } finally {
        if (ytAudio && ytAudio.videoPath !== built.outPath) {
          fs.rmSync(ytAudio.videoPath, { force: true });
        }
      }
    } else if (!yt.isConfigured() && !dryRun) {
      const msg = 'not configured (YT_CLIENT_ID/YT_CLIENT_SECRET/YT_REFRESH_TOKEN missing)';
      store.updatePost(built.postId, { yt_error: msg });
      result.notes.push(`youtube: ${msg}`);
      notify.warn(`youtube: ${msg}`);
    }

    if (!anySuccess) {
      if (ytPublished) {
        store.updatePost(built.postId, { status: 'partial' });
        result.ok = true;
        result.status = 'partial';
      } else {
        throw new Error(results.map(r => `acct ${r.acct}: ${r.error}`).join('; '));
      }
    }

    store.finishRun(runId, { status: result.status, postId: built.postId });
    return result;
    return result;
  } catch (e) {
    result.error = String(e.message || e);
    notify.error(`reel run failed: ${result.error}`);
    store.finishRun(runId, { status: 'failed', postId: result.postId, error: result.error });
    throw e;
  } finally {
    try {
      const removed = library.cleanupTemp({ hours: 24 });
      if (removed) log.info(`cleanup: removed ${removed} temp item(s)`);
    } catch (e) {
      log.warn(`cleanup: ${String(e.message).slice(0, 100)}`);
    }
    await summaryFor(result, startedAt);
  }
}

async function summaryFor(result, startedAt) {
  const minutes = ((Date.now() - startedAt.getTime()) / 60_000).toFixed(1);
  const linesOut = [
    '## Reel engine run',
    '',
    `| field | value |`,
    `|---|---|`,
    `| status | **${result.status}** |`,
    `| slot | ${result.slot || '-'} |`,
    `| theme | ${result.theme || '-'} |`,
    `| post id | ${result.postId ?? '-'} |`,
    `| media id | ${result.mediaId || '-'} |`,
    `| permalink | ${result.permalink || '-'} |`,
    `| duration | ${minutes} min |`,
    `| published today | ${safe(() => store.countPublishedToday())} |`,
  ];
  if (result.line) linesOut.push('', `> ${result.line}`);
  if (result.error) linesOut.push('', `**error:** ${result.error}`);
  if (result.notes.length) {
    linesOut.push('', ...result.notes.map((n) => `- ${n}`));
  }
  await notify.summary(linesOut.join('\n'));
  notify.setOutput('status', result.status);
  notify.setOutput('post_id', result.postId ?? '');
  notify.setOutput('media_id', result.mediaId ?? '');
}

function safe(fn) {
  try {
    return fn();
  } catch {
    return '-';
  }
}

module.exports = { run, buildPost, chooseTheme, chooseVariant, reconcileStale, tokenHealth, prepareYtAudio, shouldSkipYoutube };
