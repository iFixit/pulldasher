import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
   deployInfo,
   deployRepos,
   deployStage,
   pullNumberOf,
   readDeploy,
} from '../lib/deploy-stage.js';

const REPO = { repo: 'iFixit/ifixit', tag: 'last-deploy', lockTag: 'deploy-locked', branch: 'master' };

const commit = (sha, message, date = '2026-12-14T18:00:00Z') => ({
   sha,
   commit: { message, committer: { date } },
});

// What GitHub's compare last-deploy...master looked like on 2026-12-14: a
// PR's own branch commits ride along with its merge commit.
const COMPARE = {
   total_commits: 4,
   base_commit: commit(
      'f1bf975a3c1b',
      'Merge pull request #67196 from iFixit/psalm-template-analyzer-storage\n\nPsalm',
      '2026-12-14T18:43:25Z'
   ),
   commits: [
      commit('df03671c', 'perf: load bowser only for sampled INP visitors'),
      commit('fc8116d2', 'Merge master into inp-collector-lazy-bowser'),
      commit('5504c3de', 'Merge pull request #67278 from iFixit/inp-collector-lazy-bowser\n\nINP'),
      commit('aaaaaaaa', 'Fix the header search (#67300)'),
   ],
};

const CHECKED = Date.parse('2026-12-14T19:00:00Z') / 1000;
const at = iso => Date.parse(iso) / 1000;

test('pullNumberOf reads merge commits and squash merges, nothing else', () => {
   assert.equal(pullNumberOf('Merge pull request #67278 from iFixit/x\n\nbody'), 67278);
   assert.equal(pullNumberOf('Fix the header search (#67300)'), 67300);
   assert.equal(pullNumberOf('Merge master into inp-collector-lazy-bowser'), null);
   assert.equal(pullNumberOf('Refs #12 in the body only'), null);
   assert.equal(pullNumberOf(undefined), null);
});

test('deployInfo lists the pulls waiting and whether the list is whole', () => {
   const info = deployInfo(REPO, COMPARE, false, CHECKED);
   assert.deepEqual(info.undeployed, [67278, 67300]);
   assert.equal(info.complete, true);
   assert.equal(info.deployed_sha, 'f1bf975a3c1b');
   assert.equal(info.deployed_commit_at, at('2026-12-14T18:43:25Z'));
   assert.equal(info.pending_commits, 4);
   assert.equal(info.locked, false);

   const cut = deployInfo(REPO, { ...COMPARE, total_commits: 400 }, false, CHECKED);
   assert.equal(cut.complete, false);
});

const pull = (number, merged_at, base = 'master') => ({ number, merged_at, base });

test('deployStage: waiting, locked, deployed, merged elsewhere', () => {
   const info = deployInfo(REPO, COMPARE, false, CHECKED);
   assert.equal(deployStage(pull(67278, at('2026-12-14T18:58:35Z')), info), 'waiting');
   assert.equal(deployStage(pull(67196, at('2026-12-14T18:43:25Z')), info), 'deployed');
   assert.equal(deployStage(pull(60000, at('2026-01-01T00:00:00Z')), info), 'deployed');
   assert.equal(deployStage(pull(67001, at('2026-12-10T00:00:00Z'), 'release'), info), 'elsewhere');

   const locked = deployInfo(REPO, COMPARE, true, CHECKED);
   assert.equal(deployStage(pull(67278, at('2026-12-14T18:58:35Z')), locked), 'locked');
   assert.equal(deployStage(pull(67196, at('2026-12-14T18:43:25Z')), locked), 'deployed');
});

test('deployStage: a pull merged after the record was read is waiting', () => {
   const info = deployInfo(REPO, COMPARE, false, CHECKED);
   assert.equal(deployStage(pull(67400, CHECKED + 30), info), 'waiting');
});

test('deployStage: past a cut-short compare only older merges are known', () => {
   const info = deployInfo(REPO, { ...COMPARE, total_commits: 400 }, false, CHECKED);
   assert.equal(deployStage(pull(60000, at('2026-12-01T00:00:00Z')), info), 'deployed');
   assert.equal(deployStage(pull(67350, at('2026-12-14T18:50:00Z')), info), null);
   assert.equal(deployStage(pull(67278, at('2026-12-14T18:58:35Z')), info), 'waiting');
});

test('deployStage degrades to null with no record or a failed one', () => {
   assert.equal(deployStage(pull(1, CHECKED - 10), null), null);
   assert.equal(deployStage(pull(1, CHECKED - 10), { error: 'no last-deploy tag' }), null);
});

test('deployRepos fills in each repo’s defaults', () => {
   assert.deepEqual(deployRepos({ 'iFixit/ifixit': { lockTag: 'deploy-locked' } }), [
      { repo: 'iFixit/ifixit', tag: 'last-deploy', lockTag: 'deploy-locked', branch: 'master' },
   ]);
   assert.deepEqual(deployRepos(undefined), []);
});

/** octokit's REST namespace, answering from fixtures */
function fakeRest({ compare = COMPARE, lock = true, compareStatus = null } = {}) {
   const calls = [];
   return {
      calls,
      repos: {
         compareCommits: async args => {
            calls.push(['compare', args]);
            if (compareStatus) throw Object.assign(new Error('nope'), { status: compareStatus });
            return { data: compare };
         },
      },
      git: {
         getRef: async args => {
            calls.push(['ref', args]);
            if (!lock) throw Object.assign(new Error('Not Found'), { status: 404 });
            return { data: { ref: `refs/${args.ref}` } };
         },
      },
   };
}

test('readDeploy compares the tag with the branch and reads the lock tag', async () => {
   const rest = fakeRest();
   const info = await readDeploy(rest, REPO, CHECKED);
   assert.equal(info.locked, true);
   assert.deepEqual(info.undeployed, [67278, 67300]);
   assert.deepEqual(rest.calls, [
      [
         'compare',
         {
            owner: 'iFixit',
            repo: 'ifixit',
            base: 'last-deploy',
            head: 'master',
            per_page: 250,
         },
      ],
      ['ref', { owner: 'iFixit', repo: 'ifixit', ref: 'tags/deploy-locked' }],
   ]);
});

test('readDeploy: no lock tag on GitHub reads as unlocked', async () => {
   const info = await readDeploy(fakeRest({ lock: false }), REPO, CHECKED);
   assert.equal(info.locked, false);
});

test('readDeploy: a missing deploy tag comes back as an error record', async () => {
   const info = await readDeploy(fakeRest({ compareStatus: 404 }), REPO, CHECKED);
   assert.equal(info.error, 'no last-deploy tag');
   assert.equal(deployStage(pull(1, CHECKED - 10), info), null);
});

test('readDeploy’s compare arguments make the URL GitHub serves (no network)', async () => {
   const { Octokit } = await import('@octokit/rest');
   const real = new Octokit().rest;
   const rest = fakeRest();
   await readDeploy(rest, REPO, CHECKED);
   const [, args] = rest.calls.find(([kind]) => kind === 'compare');
   const { method, url } = real.repos.compareCommits.endpoint(args);
   assert.equal(method, 'GET');
   assert.equal(url, 'https://api.github.com/repos/iFixit/ifixit/compare/last-deploy...master?per_page=250');
});
