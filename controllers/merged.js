import config from '../lib/config-loader.js';
import db from '../lib/db.js';
import git from '../lib/git-manager.js';
import { sharedValue } from '../lib/ttl-cache.js';
import { deployReader, deployRepos, deployStage } from '../lib/deploy-stage.js';
import {
   labelsQuery,
   mergedQueries,
   parseMergedQuery,
   toMergedRecord,
} from '../lib/merged.js';
import { DEFAULT_PROJECT_PREFIX } from '../shared/dist/index.js';

/** how long the repo picker's list is kept: a new repo's first merge can wait */
const REPOS_TTL_MS = 10 * 60 * 1000;

/** Every repo with a merged PR, busiest first: the repo picker's choices,
 * which reach past the repos the live board tracks today. */
export async function mergedRepos(query) {
   const rows = await query(
      'SELECT repo FROM pulls WHERE date_merged IS NOT NULL GROUP BY repo ORDER BY COUNT(*) DESC'
   );
   return rows.map(r => r.repo);
}

/** What a repo's deploy record says about the deploy as a whole, for the
 * response's `deploys`: the stage of each pull is on the pull. */
function deploySummary(info) {
   // read a while ago: GitHub hasn't given a newer one (deployReader)
   const stale = info.stale ? { stale: true } : {};
   if (info.kind === 'workflows') {
      const base = { kind: 'workflows', branch: info.branch, workflows: info.workflows };
      if (info.error) return { ...base, error: info.error };
      // merges of the listed ones whose deploy is running, or failed
      return {
         ...base,
         deploying: info.deploying,
         failed: info.failed,
         checked_at: info.checked_at,
         ...stale,
      };
   }
   if (info.error) return { kind: 'tag', tag: info.tag, branch: info.branch, error: info.error };
   return {
      kind: 'tag',
      tag: info.tag,
      branch: info.branch,
      locked: info.locked,
      deployed_sha: info.deployed_sha,
      pending_commits: info.pending_commits,
      // PRs merged since the tag (whole only when the compare listed every commit)
      waiting_pulls: info.undeployed.length,
      checked_at: info.checked_at,
      ...stale,
   };
}

/**
 * The merged list, with its collaborators passed in so a test can stand in
 * for MySQL and GitHub. `query(sql, params)` resolves to rows; `deploy(repo)`
 * to that repo's deploy record (lib/deploy-stage.js), or null for a repo
 * with none configured, and must be quick and never reject (deployReader):
 * the rows are ready and wait for it; `repos()` to every repo with a merge.
 */
export function mergedList({ query, deploy, repos: allRepos, prefix }) {
   return async function list(reqQuery) {
      const f = parseMergedQuery(reqQuery, prefix);
      if (f.error) return { status: 400, body: { error: f.error } };
      const q = mergedQueries(f);
      const [rows, [{ total }], repoChoices] = await Promise.all([
         query(q.page.sql, q.page.params),
         query(q.count.sql, q.count.params),
         allRepos(),
      ]);
      const labelRows = rows.length ? await query(...Object.values(labelsQuery(rows))) : [];
      const labels = new Map();
      for (const l of labelRows) {
         const key = `${l.repo}#${l.number}`;
         if (!labels.has(key)) labels.set(key, []);
         labels.get(key).push(l.title);
      }
      const repos = [...new Set(rows.map(r => r.repo))];
      const infos = new Map(await Promise.all(repos.map(async r => [r, await deploy(r)])));
      const pulls = rows.map(row => {
         const info = infos.get(row.repo);
         const stage = deployStage(
            {
               number: row.number,
               base: row.base_branch,
               merged_at: row.date_merged == null ? null : Number(row.date_merged),
            },
            info
         );
         return toMergedRecord(row, labels.get(`${row.repo}#${row.number}`) ?? [], stage, prefix);
      });
      const deploys = {};
      for (const [repo, info] of infos) if (info) deploys[repo] = deploySummary(info);
      return {
         status: 200,
         body: {
            total: Number(total),
            page: f.page,
            per_page: f.perPage,
            pulls,
            deploys,
            repos: repoChoices,
         },
      };
   };
}

/** One shared deploy reader per configured repo. */
function deployReaders(rest, deploys) {
   const byRepo = new Map(deployRepos(deploys).map(c => [c.repo, deployReader(rest, c)]));
   return async repo => byRepo.get(repo)?.() ?? null;
}

let list = null;
function defaultList() {
   if (list) return list;
   const query = (sql, params) => db.query(sql, params);
   const repos = sharedValue(REPOS_TTL_MS, () => mergedRepos(query));
   list = mergedList({
      query,
      repos: () => repos.get(),
      deploy: deployReaders(git.github, config.deploys),
      prefix: config.projects?.labelPrefix || DEFAULT_PROJECT_PREFIX,
   });
   return list;
}

export default {
   /**
    * GET /merged-data (session) and /api/v1/merged (Bearer): merged pulls,
    * newest merge first, with each one's deploy stage where its repo's
    * deploy is configured (a tag, or deploy workflows).
    */
   getMerged: function (req, res) {
      defaultList()(req.query)
         .then(({ status, body }) => res.status(status).json(body))
         .catch(err => {
            console.error('merged:', err);
            res.status(500).json({ error: 'merged' });
         });
   },
};
