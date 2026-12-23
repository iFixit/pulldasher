import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
   DEFAULT_PER_PAGE,
   MAX_PER_PAGE,
   mergedQueries,
   parseMergedQuery,
   toMergedRecord,
} from '../lib/merged.js';
import { mergedList } from '../controllers/merged.js';
import { deployInfo } from '../lib/deploy-stage.js';

const day = iso => Date.parse(`${iso}T00:00:00Z`) / 1000;

test('parseMergedQuery: defaults', () => {
   const f = parseMergedQuery({});
   assert.deepEqual(f, {
      words: [],
      repos: [],
      authors: [],
      labels: [],
      project: null,
      since: null,
      until: null,
      page: 1,
      perPage: DEFAULT_PER_PAGE,
   });
});

test('parseMergedQuery: words, lists, project, days', () => {
   const f = parseMergedQuery({
         q: '  header   search ',
         repo: 'iFixit/ifixit,iFixit/pulldasher',
         author: ['alice', 'bob'],
         label: 'bug',
         project: 'new-header',
         since: '2026-12-01',
         until: '2026-12-14',
         page: '3',
         per_page: '999',
   });
   assert.deepEqual(f.words, ['header', 'search']);
   assert.deepEqual(f.repos, ['iFixit/ifixit', 'iFixit/pulldasher']);
   assert.deepEqual(f.authors, ['alice', 'bob']);
   assert.deepEqual(f.labels, ['bug']);
   assert.equal(f.project, 'new-header');
   assert.equal(f.since, day('2026-12-01'));
   // until counts its whole day
   assert.equal(f.until, day('2026-12-15'));
   assert.equal(f.page, 3);
   assert.equal(f.perPage, MAX_PER_PAGE);
});

test('parseMergedQuery: bad input is an error', () => {
   assert.match(parseMergedQuery({ since: '12/01/2026' }).error, /since/);
   assert.match(parseMergedQuery({ until: '2026-02-30' }).error, /until/);
   assert.match(parseMergedQuery({ since: '2026-12-10', until: '2026-12-01' }).error, /after/);
   assert.match(parseMergedQuery({ page: '0' }).error, /page/);
   assert.match(parseMergedQuery({ per_page: 'ten' }).error, /per_page/);
   assert.match(parseMergedQuery({ page: '1e18' }).error, /page/);
   assert.match(parseMergedQuery({ page: '1e300' }).error, /page/);
   assert.match(parseMergedQuery({ since: '2026-13-01T00:00:00Z' }).error, /since/);
   assert.match(parseMergedQuery({ since: '2026-12-01T00:00:00' }).error, /since/);
});

test('parseMergedQuery: an instant is taken as it is, until not counted', () => {
   // Dec 12 in California, as the board asks for it
   const f = parseMergedQuery({
      since: '2026-12-12T08:00:00.000Z',
      until: '2026-12-13T08:00:00Z',
   });
   assert.equal(f.since, day('2026-12-12') + 8 * 3600);
   assert.equal(f.until, day('2026-12-13') + 8 * 3600);
});

test('mergedQueries: newest merge first, every word matched somewhere', () => {
   const q = mergedQueries(parseMergedQuery({ q: '50%_off', repo: 'a/b', page: '2', per_page: '10' }));
   // one direction throughout, so the date_merged index can serve it
   assert.match(q.page.sql, /ORDER BY p\.date_merged DESC, p\.repo DESC, p\.number DESC/);
   assert.match(q.page.sql, /p\.date_merged IS NOT NULL/);
   assert.match(q.page.sql, /LIMIT \? OFFSET \?$/);
   // the word's own % and _ are literal
   const like = '%50\\%\\_off%';
   assert.deepEqual(q.page.params, [like, like, like, like, like, ['a/b'], 10, 10]);
   assert.deepEqual(q.count.params, [like, like, like, like, like, ['a/b']]);
   assert.doesNotMatch(q.count.sql, /LIMIT/);
});

test('mergedQueries: a label filter needs each label', () => {
   const q = mergedQueries(parseMergedQuery({ label: 'bug,ui' }));
   assert.equal(q.page.sql.match(/l\.title = \?/g).length, 2);
});

const ROW = {
   repo: 'iFixit/ifixit',
   number: 67278,
   title: 'INP Metrics Collector',
   body: 'Lazy-load bowser',
   owner: 'alice',
   base_branch: 'master',
   head_sha: 'abc',
   date: 1765600000,
   date_merged: Date.parse('2026-12-14T18:58:35Z') / 1000,
   additions: 40,
   deletions: 3,
};

test('mergedQueries: a project filter goes by the label that names the project', () => {
   const params = project => mergedQueries(parseMergedQuery({ project }), 'P-').count.params;
   assert.deepEqual(params('perf'), ['P-perf', 'P-_%', 'P-_%', 'P-misc']);
   // misc only counts with no real project beside it
   assert.deepEqual(params('misc'), ['P-misc', 'P-_%', 'P-_%', 'P-misc']);
   assert.match(mergedQueries(parseMergedQuery({ project: 'perf' }), 'P-').count.sql, /o\.title/);
});

test('toMergedRecord: the project is the board’s own rule for one', () => {
   assert.equal(toMergedRecord(ROW, ['P-misc', 'P-perf'], null).project, 'perf');
   assert.equal(toMergedRecord(ROW, ['P-misc'], null).project, 'misc');
   assert.equal(toMergedRecord(ROW, ['bug'], null).project, null);
});

test('toMergedRecord: wire shape with project slug and ISO times', () => {
   const r = toMergedRecord(ROW, ['bug', 'P-perf'], 'waiting');
   assert.equal(r.id, 'iFixit/ifixit#67278');
   assert.equal(r.url, 'https://github.com/iFixit/ifixit/pull/67278');
   assert.equal(r.author, 'alice');
   assert.equal(r.project, 'perf');
   assert.equal(r.merged_at, '2026-12-14T18:58:35.000Z');
   assert.equal(r.stage, 'waiting');
});

/** a stand-in for db.query: answers by which query it is */
function fakeQuery(rows, labels) {
   const seen = [];
   const query = async (sql, params) => {
      seen.push([sql, params]);
      if (sql.startsWith('SELECT COUNT')) return [{ total: rows.length }];
      if (sql.includes('FROM pull_labels WHERE')) return labels;
      return rows;
   };
   return { query, seen };
}

test('mergedList: a page with labels and stages, and each repo’s deploy summary', async () => {
   const other = { ...ROW, repo: 'iFixit/pulldasher', number: 12, base_branch: 'master' };
   const old = { ...ROW, number: 60000, date_merged: Date.parse('2026-11-01T00:00:00Z') / 1000 };
   const { query, seen } = fakeQuery(
      [ROW, other, old],
      [
         { repo: 'iFixit/ifixit', number: 67278, title: 'P-perf' },
         { repo: 'iFixit/ifixit', number: 67278, title: 'bug' },
      ]
   );
   const checked = Date.parse('2026-12-14T19:00:00Z') / 1000;
   const info = deployInfo(
      { tag: 'last-deploy', branch: 'master' },
      {
         total_commits: 1,
         base_commit: { sha: 'f1bf', commit: { committer: { date: '2026-12-14T18:43:25Z' } } },
         commits: [{ commit: { message: 'Merge pull request #67278 from iFixit/x' } }],
      },
      true,
      checked
   );
   const list = mergedList({
      query,
      deploy: async repo => (repo === 'iFixit/ifixit' ? info : null),
      repos: async () => ['iFixit/ifixit', 'iFixit/pulldasher', 'iFixit/ops'],
      prefix: 'P-',
   });
   const { status, body } = await list({});
   assert.equal(status, 200);
   assert.equal(body.total, 3);
   assert.deepEqual(
      body.pulls.map(p => [p.id, p.stage, p.project]),
      [
         ['iFixit/ifixit#67278', 'locked', 'perf'],
         ['iFixit/pulldasher#12', null, null],
         ['iFixit/ifixit#60000', 'deployed', null],
      ]
   );
   assert.deepEqual(body.pulls[0].labels, ['P-perf', 'bug']);
   // every repo with a merge, for the repo picker
   assert.deepEqual(body.repos, ['iFixit/ifixit', 'iFixit/pulldasher', 'iFixit/ops']);
   assert.deepEqual(body.deploys, {
      'iFixit/ifixit': {
         kind: 'tag',
         tag: 'last-deploy',
         branch: 'master',
         locked: true,
         deployed_sha: 'f1bf',
         pending_commits: 1,
         waiting_pulls: 1,
         checked_at: checked,
      },
   });
   // the label lookup asks for exactly the page's pulls
   const labelCall = seen.find(([sql]) => sql.includes('FROM pull_labels WHERE'));
   assert.deepEqual(labelCall[1], [
      [
         ['iFixit/ifixit', 67278],
         ['iFixit/pulldasher', 12],
         ['iFixit/ifixit', 60000],
      ],
   ]);
});

test('mergedList: an empty page asks for no labels; bad input is a 400', async () => {
   const { query, seen } = fakeQuery([], []);
   const list = mergedList({
      query,
      deploy: async () => null,
      repos: async () => [],
      prefix: 'P-',
   });
   const { body } = await list({ q: 'nothing' });
   assert.deepEqual(body.pulls, []);
   assert.equal(seen.length, 2);
   const bad = await list({ since: 'yesterday' });
   assert.equal(bad.status, 400);
});

test('mergedRepos: the repos with merges, busiest first', async () => {
   const { mergedRepos } = await import('../controllers/merged.js');
   const seen = [];
   const repos = await mergedRepos(async sql => {
      seen.push(sql);
      return [{ repo: 'iFixit/ifixit' }, { repo: 'iFixit/ops' }];
   });
   assert.deepEqual(repos, ['iFixit/ifixit', 'iFixit/ops']);
   assert.match(seen[0], /date_merged IS NOT NULL GROUP BY repo ORDER BY COUNT\(\*\) DESC/);
});

test('mergedList: a repo that deploys from workflows gets its stages and counts', async () => {
   const WF = await import('./fixtures/workflow-deploy.js');
   const { workflowDeployInfo } = await import('../lib/deploy-stage.js');
   const merged = iso => Date.parse(iso) / 1000;
   const rows = [
      { ...ROW, repo: 'acme/tools', number: 103, base_branch: 'main', date_merged: merged('2026-12-14T16:00:00Z') },
      { ...ROW, repo: 'acme/tools', number: 106, base_branch: 'main', date_merged: merged('2026-12-14T18:00:00Z') },
   ];
   const { query } = fakeQuery(rows, []);
   const info = workflowDeployInfo(WF.REPO, WF.COMMITS, WF.RUNS, WF.CHECKED);
   const list = mergedList({
      query,
      deploy: async () => info,
      repos: async () => ['acme/tools'],
      prefix: 'P-',
   });
   const { body } = await list({});
   assert.deepEqual(
      body.pulls.map(p => [p.number, p.stage]),
      [
         [103, 'failed'],
         [106, 'live'],
      ]
   );
   assert.deepEqual(body.deploys['acme/tools'], {
      kind: 'workflows',
      branch: 'main',
      workflows: ['web-deploy.yml', 'Script deploy'],
      deploying: 1,
      failed: 1,
      checked_at: WF.CHECKED,
   });
});

test('mergedList: a stale deploy record says so', async () => {
   const { query } = fakeQuery([ROW], []);
   const checked = Date.parse('2026-12-14T19:00:00Z') / 1000;
   const info = {
      ...deployInfo({ tag: 'last-deploy', branch: 'master' }, { commits: [] }, false, checked),
      stale: true,
   };
   const list = mergedList({
      query,
      deploy: async () => info,
      repos: async () => [],
      prefix: 'P-',
   });
   const { body } = await list({});
   assert.equal(body.deploys['iFixit/ifixit'].stale, true);
   assert.equal(body.deploys['iFixit/ifixit'].checked_at, checked);
});
