import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { redactUrl, signBody, useBodyParsers } from '../lib/body-parsers.js';

// a JSON body just past the general 1 MB limit, the size of a big webhook
const big = JSON.stringify({ action: 'edited', body: 'x'.repeat(2 * 1024 * 1024) });

async function withServer(t) {
   const app = express();
   useBodyParsers(app, 's3cret');
   app.post('/hooks/main', (req, res) => res.json({ got: req.body.body.length }));
   app.post('/roadmap', (req, res) => res.json({ got: req.body.body.length }));
   const server = await new Promise(resolve => {
      const s = app.listen(0, () => resolve(s));
   });
   t.after(() => server.close());
   return `http://127.0.0.1:${server.address().port}`;
}

const post = (url, body, type, { secret = 's3cret', sign = true } = {}) =>
   fetch(url, {
      method: 'POST',
      headers: {
         'content-type': type,
         ...(sign && url.includes('/hooks/') ? { 'x-hub-signature-256': signBody(secret, body) } : {}),
      },
      body,
   });

test('a webhook past 1 MB is parsed', async t => {
   const base = await withServer(t);
   const res = await post(`${base}/hooks/main`, big, 'application/json');
   assert.equal(res.status, 200);
   assert.equal((await res.json()).got, 2 * 1024 * 1024);
});

test('a form-encoded webhook past 1 MB is parsed', async t => {
   const base = await withServer(t);
   const form = new URLSearchParams({ body: 'x'.repeat(2 * 1024 * 1024) }).toString();
   const res = await post(
      `${base}/hooks/main`,
      form,
      'application/x-www-form-urlencoded'
   );
   assert.equal(res.status, 200);
});

test('other routes keep the 1 MB limit', async t => {
   const base = await withServer(t);
   const res = await post(`${base}/roadmap`, big, 'application/json');
   assert.equal(res.status, 413);
});

test('a webhook without the secret is refused before its body is read', async t => {
   const base = await withServer(t);
   const res = await post(`${base}/hooks/main?secret=s3cret`, big, 'application/json', { sign: false });
   assert.equal(res.status, 401);
});

test('a webhook signed with the wrong secret is refused', async t => {
   const base = await withServer(t);
   const res = await post(`${base}/hooks/main`, big, 'application/json', { secret: 'wrong' });
   assert.equal(res.status, 401);
});

test('a signature over a different body is refused', async t => {
   const base = await withServer(t);
   const res = await fetch(`${base}/hooks/main`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hub-signature-256': signBody('s3cret', '{"body":"a"}') },
      body: '{"body":"b"}',
   });
   assert.equal(res.status, 401);
});

test('the ?secret= fallback works only when enabled', async t => {
   const app = express();
   useBodyParsers(app, 's3cret', { allowQuerySecret: true });
   app.post('/hooks/main', (req, res) => res.json({ got: req.body.body.length }));
   const server = await new Promise(resolve => {
      const s = app.listen(0, () => resolve(s));
   });
   t.after(() => server.close());
   const base = `http://127.0.0.1:${server.address().port}`;
   const ok = await post(`${base}/hooks/main?secret=s3cret`, big, 'application/json', { sign: false });
   assert.equal(ok.status, 200);
   const bad = await post(`${base}/hooks/main?secret=nope`, big, 'application/json', { sign: false });
   assert.equal(bad.status, 401);
});

test('redactUrl hides the secret', () => {
   assert.equal(redactUrl('/hooks/main?a=1&secret=abc&b=2'), '/hooks/main?a=1&secret=[REDACTED]&b=2');
});
