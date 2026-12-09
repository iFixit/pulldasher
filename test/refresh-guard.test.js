import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mayRefresh } from '../lib/refresh-guard.js';

const repos = [{ name: 'test/repo-a' }, 'test/repo-b'];
const authed = { user: { username: 'kyle' } };

test('refresh needs an authenticated socket', async () => {
   assert.equal(await mayRefresh({}, 'test/repo-a', 1, repos), false);
   assert.equal(await mayRefresh(authed, 'test/repo-a', 1, repos), true);
});

test('refresh is limited to configured repos', async () => {
   assert.equal(await mayRefresh(authed, 'Test/Repo-B', 2, repos), true);
   assert.equal(await mayRefresh(authed, 'someone/private', 2, repos), false);
   assert.equal(await mayRefresh(authed, { toString: () => 'test/repo-a' }, 2, repos), false);
});

test('refresh outside configured repos needs a pull the DB holds', async () => {
   const asked = [];
   const hasPull = async (repo, number) => {
      asked.push([repo, number]);
      return repo === 'test/unlisted' && number === 5;
   };
   assert.equal(await mayRefresh(authed, 'test/unlisted', '5', repos, hasPull), true);
   assert.equal(await mayRefresh(authed, 'test/unlisted', 6, repos, hasPull), false);
   assert.equal(await mayRefresh(authed, 'test/repo-a', 1, repos, hasPull), true);
   assert.equal(await mayRefresh({}, 'test/unlisted', 5, repos, hasPull), false);
   // configured repos and refused sockets never reach the DB
   assert.deepEqual(asked, [
      ['test/unlisted', 5],
      ['test/unlisted', 6],
   ]);
});

test('refresh needs a positive integer pull number', async () => {
   for (const n of [0, -1, 1.5, 'x', null]) {
      assert.equal(await mayRefresh(authed, 'test/repo-a', n, repos), false);
   }
   assert.equal(await mayRefresh(authed, 'test/repo-a', '42', repos), true);
});
