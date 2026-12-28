'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { env } = require('../src/config');
const fb = require('../src/publish/facebook');

test('configuredAccounts resolves FB_PAGE_ID/TOKEN per account suffix', () => {
  const saved = {
    FB_PAGE_ID: env.FB_PAGE_ID,
    FB_PAGE_TOKEN: env.FB_PAGE_TOKEN,
    FB_PAGE_ID_2: env.FB_PAGE_ID_2,
    FB_PAGE_TOKEN_2: env.FB_PAGE_TOKEN_2,
    FB_PAGE_ID_3: env.FB_PAGE_ID_3,
    FB_PAGE_TOKEN_3: env.FB_PAGE_TOKEN_3,
  };
  try {
    env.FB_PAGE_ID = '111';
    env.FB_PAGE_TOKEN = 'tok1';
    env.FB_PAGE_ID_2 = '222';
    env.FB_PAGE_TOKEN_2 = 'tok2';
    env.FB_PAGE_ID_3 = '';
    env.FB_PAGE_TOKEN_3 = 'tok3';

    assert.equal(fb.isConfigured(0), true);
    assert.equal(fb.isConfigured(1), true);
    assert.equal(fb.isConfigured(2), false);
    assert.deepEqual(fb.configuredAccounts(), [0, 1]);
    assert.equal(fb.pageId(1), '222');
    assert.equal(fb.pageToken(1), 'tok2');
  } finally {
    Object.assign(env, saved);
  }
});

test('publishReel targets the matching page id and token for account 1', async () => {
  const tmpVideo = path.join(os.tmpdir(), `fb-test-${process.pid}.mp4`);
  fs.writeFileSync(tmpVideo, Buffer.from('fake-mp4-bytes'));
  const origFetch = global.fetch;
  const saved = { FB_PAGE_ID_2: env.FB_PAGE_ID_2, FB_PAGE_TOKEN_2: env.FB_PAGE_TOKEN_2 };
  const calls = [];
  try {
    env.FB_PAGE_ID_2 = '222333';
    env.FB_PAGE_TOKEN_2 = 'page-tok-2';
    global.fetch = async (url, opts) => {
      calls.push({ url: String(url), auth: opts && opts.headers && opts.headers.Authorization, body: opts && opts.body });
      if (String(url).includes('rupload.example')) {
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      if (String(opts.body).includes('upload_phase=start')) {
        return new Response(JSON.stringify({ video_id: 'vid99', upload_url: 'https://rupload.example/up' }), { status: 200 });
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    };

    const res = await fb.publishReel({ videoPath: tmpVideo, description: 'desc2', title: 'title2', account: 1 });
    assert.equal(res.videoId, 'vid99');
    assert.equal(res.url, 'https://www.facebook.com/222333/videos/vid99');
    assert.equal(calls.length, 3);
    assert.match(calls[0].url, /\/222333\/video_reels$/);
    assert.match(String(calls[0].body), /access_token=page-tok-2/);
    assert.equal(calls[1].auth, 'OAuth page-tok-2');
    assert.match(calls[2].url, /\/222333\/video_reels$/);
    assert.match(String(calls[2].body), /video_id=vid99/);
  } finally {
    global.fetch = origFetch;
    Object.assign(env, saved);
    fs.rmSync(tmpVideo, { force: true });
  }
});
