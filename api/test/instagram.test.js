const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const AWS = require('aws-sdk');
const mysql = require('../src/lib/db');
const instagram = require('../src/lib/platforms/instagram');
const facebook = require('../src/lib/platforms/facebook');
const twitter = require('../src/lib/platforms/twitter');
const { publishPost } = require('../src/lib/post-publisher');

Object.assign(process.env, {
  AWS_EC2_METADATA_DISABLED: 'true',
  SOCIAL_API_KEY: 'queue-key', S3_BUCKET: 'images', CDN_DOMAIN: 'cdn.example',
  INSTAGRAM_ACCOUNT_ID: '123', FACEBOOK_PAGE_ACCESS_TOKEN: 'page-token',
  SLACK_WEBHOOK_URL: '',
});

const base = { id: 2, text_content: 'Short', twitter_text: 'Short @bank', link_url: 'https://example.org/?utm_source=twitter' };
const variant = { instagram_text: 'Long\n\n• One\n• Two\n• Three', instagram_image_url: 'https://cdn.example/ig.jpg' };
const post = { text: variant.instagram_text, imageUrl: variant.instagram_image_url, linkUrl: base.link_url };

function db(accounts, prior = []) {
  return {
    async query(sql) {
      if (sql.startsWith('SELECT platform FROM')) return accounts.map(platform => ({ platform }));
      if (sql.startsWith('SELECT platform, status')) return prior.map(platform => ({ platform, status: 'success' }));
      return [];
    },
  };
}

beforeEach(t => {
  t.mock.method(global, 'fetch', async () => { throw Error('Unexpected network request'); });
});

test('queue uploads separate assets and persists one row with both captions', async t => {
  const uploads = [];
  // The handler constructs its S3 client at module load.
  t.mock.method(AWS, 'S3', function () {
    return { putObject(input) { uploads.push(input); return { promise: async () => {} }; } };
  });
  const { handler } = require('../src/handlers/social-queue');
  const inserts = [];
  t.mock.method(mysql, 'query', async (sql, row) => {
    assert.match(sql, /INSERT INTO social_posts/);
    inserts.push(row);
    return { insertId: 2 };
  });
  t.mock.method(mysql, 'end', async () => {});
  const enqueue = fields => handler({
    httpMethod: 'POST', headers: { 'x-api-key': 'queue-key' },
    body: JSON.stringify({ ...base, image_base64: 'YWJj', ...fields }),
  });
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9]).toString('base64');
  const fields = { instagram_text: variant.instagram_text, instagram_image_base64: jpeg };
  for (const invalid of [
    { instagram_text: 'Missing image' }, { instagram_image_base64: jpeg },
    { ...fields, instagram_text: 'a'.repeat(2199) },
    { ...fields, instagram_image_base64: 'YWJj' }, { ...fields, instagram_text: 'a'.repeat(2201) },
  ]) assert.equal((await enqueue(invalid)).statusCode, 400);
  assert.equal(uploads.length, 0);
  assert.equal((await enqueue(fields)).statusCode, 200);
  assert.equal(inserts.length, 1);
  assert.equal(inserts[0].instagram_text, variant.instagram_text + '\n\nLink in bio.');
  assert.equal(inserts[0].text_content, base.text_content);
  assert.match(inserts[0].instagram_image_url, /^https:\/\/cdn.example\/social-images\/.+\.jpg$/);
  assert.match(inserts[0].image_url, /\.png$/);
  assert.deepEqual(uploads.map(u => u.ContentType), ['image/png', 'image/jpeg']);
  assert.equal(uploads[1].Body.toString('base64'), jpeg);
  assert.equal((await enqueue({})).statusCode, 200);
  assert.equal(inserts[1].instagram_text, undefined);
});

test('only eligible Instagram receives the variant, preserving ordinary and X text and retries', async t => {
  const calls = {};
  for (const [name, mod] of Object.entries({ twitter, facebook, instagram })) {
    calls[name] = [];
    t.mock.method(mod, 'post', async input => { calls[name].push(input); return { postId: name }; });
  }
  const active = ['twitter', 'facebook', 'instagram'];
  await publishPost(base, db(active));
  await publishPost({ ...base, ...variant, platforms: ['facebook'] }, db(active));
  await publishPost({ ...base, ...variant }, db(['facebook']));
  assert.equal(calls.instagram.length, 0);
  assert.equal((await publishPost({ ...base, ...variant }, db(active))).finalStatus, 'posted');
  assert.equal(calls.twitter.at(-1).text, base.twitter_text);
  assert.equal(calls.facebook.at(-1).text, base.text_content);
  assert.equal(calls.instagram[0].text, variant.instagram_text);
  assert.equal(calls.instagram[0].imageUrl, variant.instagram_image_url);
  assert.match(calls.instagram[0].linkUrl, /utm_source=instagram/);
  const retry = { ...base, ...variant, image_url: 'https://cdn.example/regular.png', attempt_count: 1 };
  await publishPost(retry, db(active, ['twitter', 'instagram']));
  assert.equal(calls.instagram.length, 1);
  assert.equal(calls.facebook.at(-1).imageUrl, retry.image_url);
  await publishPost({ ...base, platforms: ['instagram'], image_url: post.imageUrl }, db(active));
  assert.equal(calls.instagram[1].text, 'Short');
});

test('linked Instagram posts use the caption and permalink without creating a comment', async () => {
  const replies = [{ id: 'container' }, { id: 'media' }, { permalink: 'https://www.instagram.com/p/abc/' }];
  const calls = [];
  fetch.mock.mockImplementation(async (url, options) => {
    calls.push([url, options]);
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return Response.json(reply);
  });
  const result = await instagram.post(post);
  assert.deepEqual(result, { postId: 'media', postUrl: 'https://www.instagram.com/p/abc/' });
  assert.deepEqual(calls.map(([url]) => url.split('/v25.0/')[1]), [
    '123/media', '123/media_publish', 'media?fields=permalink',
  ]);
  assert.equal(calls[0][1].headers.Authorization, 'Bearer page-token');
  assert.deepEqual(JSON.parse(calls[0][1].body), { image_url: post.imageUrl, caption: post.text + '\n\nLink in bio.' });
  assert.deepEqual(JSON.parse(calls[1][1].body), { creation_id: 'container' });
});

test('link in bio is idempotent for new and legacy captions and omitted for unlinked text', () => {
  const expected = 'Story\n\nLink in bio.';
  assert.equal(instagram.buildCaption(expected, base.link_url), expected);
  assert.equal(instagram.buildCaption('Story\n\nFull story at CreditOdds.com', base.link_url), expected);
  assert.equal(instagram.buildCaption('Story. LINK IN BIO!', base.link_url), 'Story. LINK IN BIO!');
  assert.equal(instagram.buildCaption('Story', null), 'Story');
});

test('lost publish response checks container state before retrying', async () => {
  for (const state of ['PUBLISHED', 'ERROR']) {
    fetch.mock.mockImplementation(async url => {
      if (url.endsWith('/media')) return Response.json({ id: 'container' });
      if (url.endsWith('/container?fields=status_code')) return Response.json({ status_code: state });
      throw Error('timeout');
    });
    if (state === 'PUBLISHED') assert.equal((await instagram.post(post)).postId, null);
    else await assert.rejects(instagram.post(post), /timeout/);
  }
});

test('invalid media or caption fails before contacting Meta', async () => {
  await assert.rejects(instagram.post({ ...post, imageUrl: null }), /JPEG/);
  await assert.rejects(instagram.post({ ...post, text: 'a'.repeat(2201) }), /caption/);
  assert.equal(fetch.mock.callCount(), 0);
});
