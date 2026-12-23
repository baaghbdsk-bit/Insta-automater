'use strict';
/**
 * YouTube Data API v3 — Shorts publishing.
 *
 * Uploads the rendered MP4 directly to YouTube (no hosting needed). Designed
 * to be additive: a failure here is logged but never fails the Instagram run.
 *
 * Required secrets: YT_CLIENT_ID, YT_CLIENT_SECRET, YT_REFRESH_TOKEN
 * OAuth scopes needed: https://www.googleapis.com/auth/youtube.upload
 */
const { env } = require('../config');
const { log } = require('../util');
const { withRetry, sleep } = require('../net');

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const UPLOAD_URL = 'https://www.googleapis.com/upload/youtube/v3/videos';
const API_URL = 'https://www.googleapis.com/youtube/v3';

function isConfigured() {
  return !!(
    String(env.YT_CLIENT_ID || '').trim() &&
    String(env.YT_CLIENT_SECRET || '').trim() &&
    String(env.YT_REFRESH_TOKEN || '').trim()
  );
}

/** Exchange the refresh token for a short-lived access token. */
async function accessToken() {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.YT_CLIENT_ID,
      client_secret: env.YT_CLIENT_SECRET,
      refresh_token: env.YT_REFRESH_TOKEN,
      grant_type: 'refresh_token',
    }),
    signal: AbortSignal.timeout(30_000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.access_token) {
    throw new Error(`youtube token refresh failed: ${json.error_description || json.error || res.status}`);
  }
  return json.access_token;
}

function buildShortTitle(rawTitle) {
  const clean = String(rawTitle || '').replace(/\s+/g, ' ').trim();
  const tags = '#shorts #quotes';
  if (!clean) return `Daily Reminder ${tags}`;

  // Prefer a complete opening sentence (16-55 chars)
  const sentenceMatch = clean.match(/^([^.!?]+)[.!?](?:\s+|$)/);
  if (sentenceMatch) {
    const first = sentenceMatch[1].trim();
    if (first.length >= 16 && first.length <= 55) {
      return `${first} ${tags}`;
    }
  }

  // Next prefer a natural clause break (comma/semicolon/dash) so it never ends with "..."
  const clauseMatch = clean.match(/^([^,;—–]{16,52})[,;—–]\s+/);
  if (clauseMatch) {
    return `${clauseMatch[1].trim()} ${tags}`;
  }

  // If the full quote fits cleanly within YouTube's 100-char limit with hashtags, use it whole
  if (clean.length + tags.length + 1 <= 98) {
    return `${clean.replace(/[.!?]+$/, '')} ${tags}`;
  }

  // Otherwise trim cleanly at a word boundary within 80 chars and drop dangling stop words
  const cut = clean.slice(0, 80);
  const lastSpace = cut.lastIndexOf(' ');
  let trimmed = (lastSpace >= 25 ? cut.slice(0, lastSpace) : cut).replace(/[,;:.!?\s]+$/, '');
  const dangling = /\s+(?:the|a|an|and|or|but|to|of|in|on|for|with|that|who|which|when|is|are|was|were|be|can|cannot|will|would|often|than)$/i;
  while (dangling.test(trimmed) && trimmed.length > 30) {
    trimmed = trimmed.replace(dangling, '').replace(/[,;:.!?\s]+$/, '');
  }
  return `${trimmed} ${tags}`;
}

/**
 * Publish a video as a YouTube Short.
 * Returns { videoId, url } on success.
 */
async function publishShort({ videoPath, title, description, tags = [] }) {
  const fs = require('node:fs');
  if (!fs.existsSync(videoPath)) throw new Error(`video not found: ${videoPath}`);

  const token = await accessToken();
  const stat = fs.statSync(videoPath);
  const fileSize = stat.size;

  // Build metadata
  const shortTitle = buildShortTitle(title);
  const fullQuote = String(title || '').replace(/\s+/g, ' ').trim();
  const bodyParts = [];
  if (fullQuote && !String(description || '').includes(fullQuote)) {
    bodyParts.push(fullQuote);
  }
  if (description) bodyParts.push(String(description).trim());
  bodyParts.push('Save this for when you need a reminder.');
  bodyParts.push('#Shorts');
  const fullDescription = bodyParts.join('\n\n');
  const metadata = {
    snippet: {
      title: shortTitle,
      description: fullDescription,
      tags: [...tags, 'Shorts'],
      categoryId: '24', // Entertainment
    },
    status: {
      privacyStatus: 'public',
      selfDeclaredMadeForKids: false,
    },
  };

  // Step 1: Initiate resumable upload
  const initRes = await fetch(`${UPLOAD_URL}?uploadType=resumable&part=snippet,status`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Length': String(fileSize),
      'X-Upload-Content-Type': 'video/mp4',
    },
    body: JSON.stringify(metadata),
    signal: AbortSignal.timeout(30_000),
  });

  if (!initRes.ok) {
    const text = await initRes.text().catch(() => '');
    throw new Error(`youtube upload init failed: HTTP ${initRes.status} ${text.slice(0, 300)}`);
  }

  const uploadUrl = initRes.headers.get('location');
  if (!uploadUrl) throw new Error('youtube did not return an upload URL');

  log.info(`youtube: uploading ${(fileSize / 1048576).toFixed(1)} MB`);

  // Step 2: Upload the video bytes
  const buf = fs.readFileSync(videoPath);
  const uploadRes = await fetch(uploadUrl, {
    method: 'PUT',
    headers: {
      'Content-Type': 'video/mp4',
      'Content-Length': String(fileSize),
    },
    body: buf,
    signal: AbortSignal.timeout(10 * 60_000),
  });

  const uploadJson = await uploadRes.json().catch(() => ({}));
  if (!uploadRes.ok || !uploadJson.id) {
    const text = JSON.stringify(uploadJson).slice(0, 300);
    throw new Error(`youtube upload failed: HTTP ${uploadRes.status} ${text}`);
  }

  const videoId = uploadJson.id;
  const url = `https://www.youtube.com/shorts/${videoId}`;
  log.ok(`youtube: published Short ${videoId} -> ${url}`);
  return { videoId, url };
}

/**
 * Posts a top-level comment on a newly uploaded Short. Requires youtube.force-ssl
 * scope; callers wrap in try/catch so missing scope never breaks uploads.
 */
async function postComment({ videoId, text }) {
  const id = String(videoId || '').trim();
  const msg = String(text || '').trim().slice(0, 300);
  if (!id || !msg) return null;
  const tok = await accessToken();
  const res = await fetch('https://www.googleapis.com/youtube/v3/commentThreads?part=snippet', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${tok}`,
      'Content-Type': 'application/json; charset=UTF-8',
    },
    body: JSON.stringify({
      snippet: {
        videoId: id,
        topLevelComment: {
          snippet: { textOriginal: msg },
        },
      },
    }),
    signal: AbortSignal.timeout(30_000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`youtube comment failed: HTTP ${res.status} ${JSON.stringify(json).slice(0, 200)}`);
  }
  return json.id || null;
}

module.exports = { isConfigured, publishShort, postComment, accessToken, buildShortTitle };