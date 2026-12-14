import config from '../lib/config-loader.js';
import db from '../lib/db.js';
import git from '../lib/git-manager.js';
import { sharedValue } from '../lib/ttl-cache.js';
import { deployRepos, deployStage, readDeploy } from '../lib/deploy-stage.js';
import {
   labelsQuery,
   mergedQueries,
   parseMergedQuery,
   toMergedRecord,
} from '../lib/merged.js';
import { DEFAULT_PROJECT_PREFIX } from '../shared/dist/index.js';

/** how long a repo's deploy record is kept: two GETs per repo per this */
const DEPLOY_TTL_MS = 2 * 60 * 1000;

/** What a repo's deploy record says about the deploy as a whole, for the
 * response's `deploys`: the stage of each pull is on the pull. */
function deploySummary(info) {
   if (info.error) return { tag: info.tag, branch: info.branch, error: info.error };
   return {
      tag: info.tag,
      branch: info.branch,
      locked: info.locked,
      deployed_sha: info.deployed_sha,
      pending_commits: info.pending_commits,
      // PRs merged since the tag (whole only when the compare listed every commit)
      waiting_pulls: info.undeployed.length,
      checked_at: info.checked_at,
   };
}

/**
 * The merged list, with its collaborators passed in so a test can stand in
 * for MySQL and GitHub. `query(sql, params)` resolves to rows; `deploy(repo)`
 * to that repo's deploy record (lib/deploy-stage.js), or null for a repo
 * with none configured.
 */
export function mergedList({ query, deploy, prefix }) {
   return async function list(reqQuery) {
      const f = parseMergedQuery(reqQuery, prefix);
      if (f.error) return { status: 400, body: { error: f.error } };
      const q = mergedQueries(f);
      const [rows, [{ total }]] = await Promise.all([
         query(q.page.sql, q.page.params),
         query(q.count.sql, q.count.params),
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
         body: { total: Number(total), page: f.page, per_page: f.perPage, pulls, deploys },
      };
   };
}

/** One shared, TTL'd deploy read per configured repo. */
function deployReader(rest, deploys) {
   const byRepo = new Map(
      deployRepos(deploys).map(c => [c.repo, sharedValue(DEPLOY_TTL_MS, () => readDeploy(rest, c))])
   );
   return repo => (byRepo.has(repo) ? byRepo.get(repo).get() : Promise.resolve(null));
}

let list = null;
function defaultList() {
   list ??= mergedList({
      query: (sql, params) => db.query(sql, params),
      deploy: deployReader(git.github, config.deploys),
      prefix: config.projects?.labelPrefix || DEFAULT_PROJECT_PREFIX,
   });
   return list;
}

export default {
   /**
    * GET /merged-data (session) and /api/v1/merged (Bearer): merged pulls,
    * newest merge first, with each one's deploy stage where its repo has a
    * deploy tag configured.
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
