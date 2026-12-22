import { test } from 'node:test';
import assert from 'node:assert/strict';
import HooksController from '../controllers/githubHooks.js';
import dbManager from '../lib/db-manager.js';
import DBPull from '../models/db_pull.js';
import Pull from '../models/pull.js';

// GitHub sends `head.repo: null` for a pull whose head repo was deleted.
const payload = headRepo => ({
   number: 3,
   state: 'closed',
   title: 't',
   body: '',
   created_at: '2026-09-19T00:00:00Z',
   updated_at: '2026-09-20T10:01:00Z',
   closed_at: '2026-09-20T10:01:00Z',
   user: { login: 'author' },
   head: { ref: 'f', sha: 'abc', repo: headRepo },
   base: { ref: 'master', repo: { full_name: 'o/r' } },
   labels: [],
});

test('a webhook for a pull whose head repo is gone saves the pull', async t => {
   const saved = [];
   t.mock.method(dbManager, 'updatePull', async pull => saved.push(pull));
   const req = {
      hookVerified: true, // set by lib/body-parsers.js once the signature checks out
      headers: { 'content-type': 'application/json' },
      body: {
         action: 'closed',
         repository: { full_name: 'o/r' },
         pull_request: payload(null),
      },
      get: () => 'pull_request',
   };
   const status = await new Promise(resolve => {
      let code;
      const res = {
         status: c => {
            code = c;
            return res;
         },
         send: () => resolve(code),
      };
      HooksController.main(req, res);
   });

   assert.equal(status, 200);
   assert.deepEqual(saved[0].data.head, { ref: 'f', sha: 'abc', repo: null });
   const row = new DBPull(saved[0]).data;
   assert.equal(row.head_branch, 'f');
   assert.equal(row.head_sha, 'abc');
});

test('a head repo that still exists is kept', () => {
   const pull = Pull.fromGithubApi(payload({ name: 'fork', owner: { login: 'someone' } }));
   assert.deepEqual(pull.data.head.repo, { owner: { login: 'someone' }, name: 'fork' });
});

test('a pull read from the database names no head repo, since none is stored', () => {
   const row = new DBPull(Pull.fromGithubApi(payload(null))).data;
   const stored = { ...row, assignees: [], requested_reviewers: [], requested_teams: [] };
   const wire = Pull.getFromDB(stored).toObject();
   assert.deepEqual(wire.head, { ref: 'f', sha: 'abc', repo: null });
});
