import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
   deployInfo,
   deployReader,
   deployRepos,
   deployStage,
   pullNumberOf,
   readDeploy,
   workflowDeployInfo,
} from '../lib/deploy-stage.js';
import * as WF from './fixtures/workflow-deploy.js';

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

test('deployInfo lists the pulls waiting and what is deployed', () => {
   const info = deployInfo(REPO, COMPARE, false, CHECKED);
   assert.deepEqual(info.undeployed, [67278, 67300]);
   assert.equal(info.deployed_sha, 'f1bf975a3c1b');
   assert.equal(info.deployed_commit_at, at('2026-12-14T18:43:25Z'));
   assert.equal(info.deployed_number, 67196);
   assert.equal(info.pending_commits, 4);
   assert.equal(info.locked, false);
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

test('deployStage: a merge whose commit names no pull is not called deployed', () => {
   const unnamed = {
      ...COMPARE,
      total_commits: 1,
      commits: [commit('bbbbbbbb', "Merge branch 'hand-merged'")],
   };
   const info = deployInfo(REPO, unnamed, false, CHECKED);
   assert.equal(deployStage(pull(67350, at('2026-12-14T18:50:00Z')), info), null);
   // GitHub often stamps a merge a second after its commit: the deployed
   // commit's own pull is deployed all the same
   assert.equal(deployStage(pull(67196, at('2026-12-14T18:43:26Z')), info), 'deployed');
});

test('deployStage: a stale record can’t speak for a merge since', () => {
   const info = { ...deployInfo(REPO, COMPARE, false, CHECKED), stale: true };
   assert.equal(deployStage(pull(67400, CHECKED + 30), info), null);
   assert.equal(deployStage(pull(67278, at('2026-12-14T18:58:35Z')), info), 'waiting');
});

test('deployStage degrades to null with no record or a failed one', () => {
   assert.equal(deployStage(pull(1, CHECKED - 10), null), null);
   assert.equal(deployStage(pull(1, CHECKED - 10), { error: 'no last-deploy tag' }), null);
});

test('deployRepos fills in each repo’s defaults', () => {
   assert.deepEqual(deployRepos({ 'iFixit/ifixit': { lockTag: 'deploy-locked' } }), [
      { repo: 'iFixit/ifixit', kind: 'tag', tag: 'last-deploy', lockTag: 'deploy-locked', branch: 'master' },
   ]);
   assert.deepEqual(deployRepos({ 'acme/tools': { workflows: ['web-deploy.yml'], branch: 'main' } }), [
      { repo: 'acme/tools', kind: 'workflows', workflows: ['web-deploy.yml'], branch: 'main' },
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
   const info = await readDeploy(rest, REPO, () => CHECKED);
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

test('readDeploy is checked when GitHub answers, however long that took', async () => {
   let clock = CHECKED;
   const rest = fakeRest();
   const { compareCommits } = rest.repos;
   rest.repos.compareCommits = async args => {
      clock += 1800; // sat out a rate limit
      return compareCommits(args);
   };
   const info = await readDeploy(rest, REPO, () => clock);
   assert.equal(info.checked_at, CHECKED + 1800);
});

test('readDeploy: no lock tag on GitHub reads as unlocked', async () => {
   const info = await readDeploy(fakeRest({ lock: false }), REPO, () => CHECKED);
   assert.equal(info.locked, false);
});

test('readDeploy: a missing deploy tag comes back as an error record', async () => {
   const info = await readDeploy(fakeRest({ compareStatus: 404 }), REPO, () => CHECKED);
   assert.equal(info.error, 'no last-deploy tag');
   assert.equal(deployStage(pull(1, CHECKED - 10), info), null);
});

test('readDeploy’s compare arguments make the URL GitHub serves (no network)', async () => {
   const { Octokit } = await import('@octokit/rest');
   const real = new Octokit().rest;
   const rest = fakeRest();
   await readDeploy(rest, REPO, () => CHECKED);
   const [, args] = rest.calls.find(([kind]) => kind === 'compare');
   const { method, url } = real.repos.compareCommits.endpoint(args);
   assert.equal(method, 'GET');
   assert.equal(url, 'https://api.github.com/repos/iFixit/ifixit/compare/last-deploy...master?per_page=250');
});

// ---- repos that deploy from GitHub Actions on push (config `workflows`) ----

const wfInfo = () => workflowDeployInfo(WF.REPO, WF.COMMITS, WF.RUNS, WF.CHECKED);
const mergedAt = sha => at(WF.COMMITS.find(c => c.sha === sha).commit.committer.date);
const wfPull = (number, sha, base = 'main') => ({ number, base, merged_at: mergedAt(sha) });

test('workflowDeployInfo: each merge’s stage from its deploy workflows’ runs', () => {
   const info = wfInfo();
   assert.equal(info.kind, 'workflows');
   assert.deepEqual(info.stages, {
      101: 'deployed', // both its deploys succeeded
      104: 'deployed', // its run was canceled for #105's, which succeeded
      105: 'deployed',
      103: 'failed', // its web deploy failed, nothing later went out
      102: 'deploying', // a deploy still running
      106: 'live', // no deploy workflow ran: a failing test run doesn't count
      // #107 merged seconds ago (its runs may not exist yet) and #100 is
      // older than the oldest run listed: neither is known
   });
   assert.deepEqual([info.deploying, info.failed], [1, 1]);
});

test('workflowDeployInfo: a later success carries an earlier failure out', () => {
   const runs = {
      total_count: 2500,
      workflow_runs: [
         {
            head_sha: 'c106',
            path: '.github/workflows/web-deploy.yml',
            name: 'Web deploy',
            run_number: 24,
            created_at: '2026-12-14T18:00:05Z',
            status: 'completed',
            conclusion: 'success',
         },
         ...WF.RUNS.workflow_runs,
      ],
   };
   const info = workflowDeployInfo(WF.REPO, WF.COMMITS, runs, WF.CHECKED);
   assert.equal(info.stages[103], 'deployed');
   assert.equal(info.stages[106], 'deployed');
});

test('workflowDeployInfo: a listing cut short only knows merges since its oldest run', () => {
   assert.equal(wfInfo().stages[100], undefined);
   // a whole listing (every run there is) knows #100 had no run of its own:
   // it's out with the next push, which deployed
   const whole = { ...WF.RUNS, total_count: WF.RUNS.workflow_runs.length };
   assert.equal(workflowDeployInfo(WF.REPO, WF.COMMITS, whole, WF.CHECKED).stages[100], 'deployed');
});

/** stages by pull, from [sha, number] commits (newest first) and
 * [sha, conclusion, workflow file] runs (newest first; no conclusion yet is
 * running) */
function stagesOf(commits, runs) {
   const hour = i => new Date((WF.CHECKED - 3600 * (i + 1)) * 1000).toISOString();
   return workflowDeployInfo(
      WF.REPO,
      commits.map(([sha, number], i) => commit(sha, `Change (#${number})`, hour(i))),
      {
         total_count: runs.length,
         workflow_runs: runs.map(([sha, conclusion, file = 'web-deploy.yml'], i) => ({
            head_sha: sha,
            path: `.github/workflows/${file}`,
            name: file,
            run_number: runs.length - i,
            created_at: hour(i),
            status: conclusion ? 'completed' : 'in_progress',
            conclusion: conclusion ?? null,
         })),
      },
      WF.CHECKED
   ).stages;
}

test('workflowDeployInfo: a deploy canceled or skipped with none since has no stage', () => {
   assert.deepEqual(stagesOf([['c1', 1]], [['c1', 'cancelled']]), {});
   assert.deepEqual(stagesOf([['c1', 1]], [['c1', 'skipped']]), {});
   // one area out, the other canceled: not deployed
   assert.deepEqual(
      stagesOf([['c1', 1]], [['c1', 'success'], ['c1', 'cancelled', 'Script deploy']]),
      {}
   );
});

test('workflowDeployInfo: a merge pushed with a later one goes by that push’s deploy', () => {
   const push = [['c2', 2], ['c1', 1]]; // runs only ever name the push's last commit
   assert.deepEqual(stagesOf(push, [['c2', 'failure']]), { 2: 'failed' });
   assert.deepEqual(stagesOf(push, [['c2', 'cancelled']]), {});
   assert.deepEqual(stagesOf(push, [['c2', null]]), { 2: 'deploying' });
   assert.deepEqual(stagesOf(push, [['c2', 'success']]), { 1: 'deployed', 2: 'deployed' });
   assert.deepEqual(stagesOf(push, [['c2', 'success', 'tests.yml']]), { 1: 'live', 2: 'live' });
   // a run of its own, of any workflow, says it was a push of its own
   assert.deepEqual(stagesOf(push, [['c2', 'failure'], ['c1', 'success', 'tests.yml']]), {
      1: 'live',
      2: 'failed',
   });
});

test('deployStage for a workflow repo: its stage, another branch, or not known', () => {
   const info = wfInfo();
   assert.equal(deployStage(wfPull(103, 'c103'), info), 'failed');
   assert.equal(deployStage(wfPull(106, 'c106'), info), 'live');
   assert.equal(deployStage(wfPull(107, 'c107'), info), null);
   assert.equal(deployStage(wfPull(103, 'c103', 'release'), info), 'elsewhere');
   assert.equal(deployStage({ number: 999, base: 'main', merged_at: WF.CHECKED + 60 }, info), null);
});

function fakeActionsRest({ status = null } = {}) {
   const calls = [];
   return {
      calls,
      repos: {
         listCommits: async args => {
            calls.push(['commits', args]);
            if (status) throw Object.assign(new Error('nope'), { status });
            return { data: WF.COMMITS };
         },
      },
      actions: {
         listWorkflowRunsForRepo: async args => {
            calls.push(['runs', args]);
            return { data: WF.RUNS };
         },
      },
   };
}

test('readDeploy for a workflow repo: one commit listing and one run listing', async () => {
   const rest = fakeActionsRest();
   const info = await readDeploy(rest, WF.REPO, () => WF.CHECKED);
   assert.equal(info.stages[103], 'failed');
   assert.deepEqual(rest.calls, [
      ['commits', { owner: 'acme', repo: 'tools', sha: 'main', per_page: 100 }],
      ['runs', { owner: 'acme', repo: 'tools', branch: 'main', event: 'push', per_page: 100 }],
   ]);
   const { Octokit } = await import('@octokit/rest');
   const real = new Octokit().rest;
   assert.equal(
      real.actions.listWorkflowRunsForRepo.endpoint(rest.calls[1][1]).url,
      'https://api.github.com/repos/acme/tools/actions/runs?branch=main&event=push&per_page=100'
   );
   assert.equal(
      real.repos.listCommits.endpoint(rest.calls[0][1]).url,
      'https://api.github.com/repos/acme/tools/commits?sha=main&per_page=100'
   );
});

test('readDeploy for a workflow repo: a failed read is an error record', async () => {
   const info = await readDeploy(fakeActionsRest({ status: 403 }), WF.REPO, () => WF.CHECKED);
   assert.equal(info.error, 'could not read GitHub');
   assert.equal(info.kind, 'workflows');
   assert.equal(deployStage(wfPull(103, 'c103'), info), null);
});

// ---- the reader: a record per repo, never waited on past the cap ----

const settled = () => new Promise(setImmediate);

/** a deployReader on a held clock, whose reads answer when told to */
function heldReader(repoConfig = REPO) {
   const h = { now: CHECKED * 1000, reads: [], waits: [] };
   h.get = deployReader(null, repoConfig, {
      read: () => new Promise((resolve, reject) => h.reads.push({ resolve, reject })),
      now: () => h.now,
      wait: ms => new Promise(resolve => h.waits.push({ ms, up: resolve })),
   });
   return h;
}
const record = checkedAt => deployInfo(REPO, COMPARE, true, checkedAt);

test('deployReader keeps an answer for its time and shares one read', async () => {
   const h = heldReader();
   const asked = [h.get(), h.get()];
   await settled();
   assert.equal(h.reads.length, 1);
   h.reads[0].resolve(record(CHECKED));
   assert.deepEqual(await Promise.all(asked), [record(CHECKED), record(CHECKED)]);
   h.now += 119_000;
   await h.get();
   assert.equal(h.reads.length, 1);
   h.now += 2_000;
   h.get();
   await settled();
   assert.equal(h.reads.length, 2);
});

test('deployReader gives up waiting, reads on, and never piles up or keeps the timeout', async () => {
   const h = heldReader();
   const first = h.get();
   await settled();
   assert.equal(h.waits[0].ms, 1500);
   h.waits[0].up();
   const info = await first;
   assert.equal(info.error, 'GitHub hasn’t answered yet');
   assert.equal(info.branch, 'master');
   assert.equal(deployStage(pull(1, CHECKED - 10), info), null);
   // still stuck: answered at once, with no second read or wait
   assert.equal((await h.get()).error, 'GitHub hasn’t answered yet');
   assert.deepEqual([h.reads.length, h.waits.length], [1, 1]);
   // the read lands behind the scenes and the next request has it
   h.reads[0].resolve(record(CHECKED));
   await settled();
   assert.deepEqual(await h.get(), record(CHECKED));
   assert.equal(h.reads.length, 1);
});

test('deployReader falls back on the last good record, marked stale, for an hour', async () => {
   const h = heldReader();
   const first = h.get();
   await settled();
   h.reads[0].resolve(record(CHECKED));
   await first;
   h.now += 180_000;
   const slow = h.get();
   await settled();
   h.waits[1].up();
   assert.deepEqual(await slow, { ...record(CHECKED), stale: true });
   // the read then fails: still the last good one, asked again once its time is up
   h.reads[1].resolve({ branch: 'master', tag: 'last-deploy', error: 'could not read GitHub' });
   await settled();
   assert.deepEqual(await h.get(), { ...record(CHECKED), stale: true });
   assert.equal(h.reads.length, 2);
   h.now += 3600_000;
   const late = h.get();
   await settled();
   h.waits[2].up();
   assert.equal((await late).error, 'GitHub hasn’t answered yet');
});

test('deployReader: a missing tag is an answer, not a reason for the last record', async () => {
   const h = heldReader();
   const first = h.get();
   await settled();
   h.reads[0].resolve(record(CHECKED));
   await first;
   h.now += 180_000;
   const next = h.get();
   await settled();
   h.reads[1].resolve({ branch: 'master', tag: 'last-deploy', error: 'no last-deploy tag' });
   assert.equal((await next).error, 'no last-deploy tag');
});

test('deployReader: a read that throws is an error record, before or after the wait', async () => {
   const h = heldReader(WF.REPO);
   const first = h.get();
   await settled();
   h.reads[0].reject(new Error('boom'));
   assert.equal((await first).error, 'could not read GitHub');
   assert.equal((await first).kind, 'workflows');
   h.now += 180_000;
   const next = h.get();
   await settled();
   h.waits[1].up();
   await next;
   h.reads[1].reject(new Error('boom')); // an unhandled rejection would fail the run
   await settled();
   assert.equal((await h.get()).error, 'could not read GitHub');
});
