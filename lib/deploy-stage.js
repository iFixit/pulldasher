import { isFresh } from './ttl-cache.js';

/**
 * Where a merged pull stands in its repo's deploy, from git tags the deploy
 * tooling already pushes (config `deploys`, see config.example.js).
 *
 * iFixit/ifixit's Capistrano deploy (Exec/deployment/deploy.rb) force-pushes
 * a `last-deploy` tag to the sha it just put on production, and
 * `cap deploy:lock` pushes a `deploy-locked` tag that stays until
 * `cap deploy:unlock` deletes it. So for a repo with a configured tag:
 *
 *   - the commits on the deploy branch that `last-deploy` lacks are the ones
 *     waiting for the next deploy (one compare call names them all, as long
 *     as there are at most 250; GitHub's merge commits name their pull);
 *   - every other merge up to the deployed commit is on production;
 *   - the lock tag existing means the next deploy won't go out until
 *     someone unlocks.
 *
 * Nothing else is observable from GitHub: the dev and test servers update
 * from master outside it, and the repo's GitHub deployments are Vercel
 * previews.
 *
 * A repo that deploys from GitHub Actions on every push to its branch is
 * configured by those workflows instead (`workflows`, see
 * workflowDeployInfo): each merge's stage is what its deploy runs did.
 *
 * A repo with neither gets no stage at all.
 */

/** A merge commit's or a squash merge's pull number, from its first line. */
export function pullNumberOf(message) {
   const first = String(message ?? '').split('\n')[0];
   const merge = /^Merge pull request #(\d+) from /.exec(first);
   if (merge) return Number(merge[1]);
   const squash = /\(#(\d+)\)\s*$/.exec(first);
   return squash ? Number(squash[1]) : null;
}

const epochNow = () => Math.floor(Date.now() / 1000);
const toEpoch = iso => (iso ? Math.floor(Date.parse(iso) / 1000) : null);

/**
 * GitHub's compare (tag...branch) plus whether the lock tag exists -> the
 * deploy record for one repo. `undeployed` holds the pull numbers merged
 * into the branch since the tag, from the oldest 250 commits (GitHub stops
 * there); `deployed_number` is the pull the deployed commit merged.
 */
export function deployInfo(repoConfig, compare, locked, checkedAt) {
   const commits = compare.commits ?? [];
   const undeployed = new Set();
   for (const c of commits) {
      const number = pullNumberOf(c.commit?.message);
      if (number != null) undeployed.add(number);
   }
   const base = compare.base_commit;
   return {
      branch: repoConfig.branch,
      tag: repoConfig.tag,
      deployed_sha: base?.sha ?? null,
      deployed_commit_at: toEpoch(base?.commit?.committer?.date),
      deployed_number: pullNumberOf(base?.commit?.message),
      pending_commits: compare.total_commits ?? commits.length,
      undeployed: [...undeployed].sort((a, b) => a - b),
      locked,
      checked_at: checkedAt,
   };
}

/**
 * One merged pull's stage, from its repo's deploy record (null when the repo
 * has none, or reading it failed):
 *
 *   'deployed'   on production
 *   'waiting'    merged, in line for the next deploy
 *   'locked'     merged, in line, and deploys are locked
 *   'elsewhere'  merged into a branch other than the one that deploys
 *   null         not known: no record, or the record can't say
 *
 * and for a repo that deploys from workflows (workflowDeployInfo):
 *
 *   'deploying'  a deploy workflow is queued or running for it
 *   'failed'     its deploy failed, and nothing since has gone out
 *   'live'       no deploy workflow ran for it: it runs from the branch
 *
 * A pull that merged after the record was read is waiting: the record
 * hasn't seen it, so its absence from `undeployed` says nothing. After a
 * stale record (deployReader) it isn't known: a deploy may have gone out.
 */
export function deployStage(pull, info) {
   if (!info || info.error) return null;
   if (pull.base !== info.branch) return 'elsewhere';
   if (info.kind === 'workflows') return info.stages[pull.number] ?? null;
   const waiting = info.locked ? 'locked' : 'waiting';
   if (pull.merged_at == null) return null;
   if (pull.merged_at > info.checked_at) return info.stale ? null : waiting;
   if (info.undeployed.includes(pull.number)) return waiting;
   // GitHub can stamp a merge a second after its commit, so the deployed
   // commit's own pull goes by its number
   if (pull.number === info.deployed_number) return 'deployed';
   // merged since the deployed commit but not named as waiting: its commit
   // names no pull, or the compare was cut short
   return info.deployed_commit_at != null && pull.merged_at <= info.deployed_commit_at
      ? 'deployed'
      : null;
}

/** config `deploys` with each repo's defaults filled in. A repo with
 * `workflows` deploys from GitHub Actions; any other from a tag. */
export function deployRepos(deploys = {}) {
   return Object.entries(deploys).map(([repo, c]) =>
      Array.isArray(c.workflows)
         ? { repo, kind: 'workflows', workflows: c.workflows, branch: c.branch ?? 'master' }
         : {
              repo,
              kind: 'tag',
              tag: c.tag ?? 'last-deploy',
              lockTag: c.lockTag ?? null,
              branch: c.branch ?? 'master',
           }
   );
}

/** conclusions that mean a deploy didn't go out (canceled and skipped
 * runs deployed nothing, but broke nothing either) */
const FAILED = new Set(['failure', 'timed_out', 'startup_failure', 'action_required']);
/** a merge younger than this with no runs may just not have its runs yet */
const RUNS_GRACE_S = 120;

/**
 * The deploy record of a repo that deploys from GitHub Actions on push:
 * from the branch's newest commits and its newest push runs (one listing
 * each, newest first), each merge's stage.
 *
 * A merge's deploy workflows are the configured ones (by file name or by
 * workflow name) that ran on its commit. Each of them counts as:
 *   deployed   if that run or a later run of the same workflow succeeded
 *              (a later deploy carries everything merged before it, so a
 *              run canceled for a newer one, or a failure since fixed, is out)
 *   deploying  else, if one of those is queued or running
 *   failed     else, if one failed
 *   not known  else: it was canceled or skipped, and none has run since
 * and the merge's stage is the worst of them: failed, then deploying, then
 * not known (no stage), then deployed.
 *
 * GitHub runs a push's workflows on its last commit only. So a merge with
 * no run of any workflow may have been pushed along with the next commit
 * that has one, and goes by that commit's deploy: deployed if it is, and no
 * stage while it isn't, since the deploy may not have been this merge's. A
 * merge is live as merged when no deploy workflow ran for it or for a push
 * it may have been part of.
 *
 * A merge older than the oldest run listed, with none of its own listed,
 * gets no stage when the listing isn't every run there is: it may have had
 * runs the page cut off.
 */
export function workflowDeployInfo(repoConfig, commits, runsPage, checkedAt) {
   const wanted = new Set(repoConfig.workflows);
   const isDeploy = r => wanted.has(r.path?.split('/').pop()) || wanted.has(r.name);
   const allRuns = runsPage.workflow_runs ?? [];
   const runs = allRuns.filter(isDeploy);
   const whole = allRuns.length >= (runsPage.total_count ?? allRuns.length);
   const oldestRun = allRuns.length
      ? Math.min(...allRuns.map(r => toEpoch(r.created_at)))
      : null;

   const workflowState = run => {
      const later = runs.filter(r => r.path === run.path && r.run_number >= run.run_number);
      if (later.some(r => r.status === 'completed' && r.conclusion === 'success')) return 'deployed';
      if (later.some(r => r.status !== 'completed')) return 'deploying';
      if (later.some(r => FAILED.has(r.conclusion))) return 'failed';
      return null;
   };

   const ran = new Set(allRuns.map(r => r.head_sha));
   const stages = {};
   // the last commit of the push a commit was in, as far as the runs say:
   // itself, or the next newer one with a run (commits come newest first)
   let head = null;
   for (const c of commits) {
      if (ran.has(c.sha)) head = c.sha;
      const number = pullNumberOf(c.commit?.message);
      if (number == null || number in stages) continue;
      const mergedAt = toEpoch(c.commit?.committer?.date);
      const listed =
         whole ||
         (oldestRun != null && mergedAt >= oldestRun) ||
         ran.has(c.sha);
      if (!listed) continue;
      const states = new Set(runs.filter(r => r.head_sha === head).map(workflowState));
      if (states.size === 0) {
         if (checkedAt - mergedAt >= RUNS_GRACE_S) stages[number] = 'live';
         continue;
      }
      const worst = ['failed', 'deploying', null, 'deployed'].find(state => states.has(state));
      if (worst && (head === c.sha || worst === 'deployed')) stages[number] = worst;
   }
   const count = stage => Object.values(stages).filter(s => s === stage).length;
   return {
      kind: 'workflows',
      branch: repoConfig.branch,
      workflows: repoConfig.workflows,
      stages,
      deploying: count('deploying'),
      failed: count('failed'),
      checked_at: checkedAt,
   };
}

const UNREAD = 'could not read GitHub';
const UNANSWERED = 'GitHub hasn’t answered yet';

/** The deploy record of a repo that couldn't be read. */
function failedRead({ kind, branch, tag, workflows }, error, checked_at) {
   const of = kind === 'workflows' ? { kind, branch, workflows } : { branch, tag };
   return { ...of, error, checked_at };
}

/** Two GETs: the branch's newest commits and its newest push runs. */
async function readWorkflowDeploy(rest, repoConfig, clock) {
   const [owner, repo] = repoConfig.repo.split('/');
   try {
      const { data: commits } = await rest.repos.listCommits({
         owner,
         repo,
         sha: repoConfig.branch,
         per_page: 100,
      });
      const { data: runs } = await rest.actions.listWorkflowRunsForRepo({
         owner,
         repo,
         branch: repoConfig.branch,
         event: 'push',
         per_page: 100,
      });
      return workflowDeployInfo(repoConfig, commits, runs, clock());
   } catch {
      return failedRead(repoConfig, UNREAD, clock());
   }
}

/**
 * Read one repo's deploy record from GitHub: two GETs (a compare and, when
 * a lock tag is configured, that tag's ref; for a workflow repo, a commit
 * listing and a run listing). `rest` is octokit's REST
 * namespace (git-manager's `github`). A failure comes back as `{ error }`,
 * so one repo's trouble never blanks the rest. `clock` (epoch secs) is read
 * once GitHub has answered: Octokit can sit on a read for a long time.
 */
export async function readDeploy(rest, repoConfig, clock = epochNow) {
   if (repoConfig.kind === 'workflows') return readWorkflowDeploy(rest, repoConfig, clock);
   const [owner, repo] = repoConfig.repo.split('/');
   try {
      const [{ data: compare }, locked] = await Promise.all([
         rest.repos.compareCommits({
            owner,
            repo,
            // GET /repos/{owner}/{repo}/compare/{base}...{head}
            base: repoConfig.tag,
            head: repoConfig.branch,
            per_page: 250,
         }),
         repoConfig.lockTag
            ? rest.git.getRef({ owner, repo, ref: `tags/${repoConfig.lockTag}` }).then(
                 () => true,
                 err => {
                    if (err.status === 404) return false;
                    throw err;
                 }
              )
            : false,
      ]);
      return deployInfo(repoConfig, compare, locked, clock());
   } catch (err) {
      const error = err.status === 404 ? `no ${repoConfig.tag} tag` : UNREAD;
      return failedRead(repoConfig, error, clock());
   }
}

/** how long a repo's deploy record is kept: two GETs per repo per this */
const DEPLOY_TTL_MS = 2 * 60 * 1000;
/** how long a request waits for GitHub. Octokit sits out a rate limit (up to
 * an hour) and retries a 5xx for most of a minute, and the list is the DB's */
const DEPLOY_WAIT_MS = 1500;
/** how old a record may be and still stand in for one GitHub won't give */
const STALE_MS = 60 * 60 * 1000;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * One repo's deploy record, for as many requests as ask: `get()` never
 * rejects, and never takes longer than DEPLOY_WAIT_MS. One read runs at a
 * time. Past the wait, everyone asking gets the last good record, marked
 * `stale`, or an error record with none in the last hour, while the read
 * goes on; only what GitHub answers is kept. The wait counts from the read's
 * start, so while it's stuck nobody else waits at all. A read that fails
 * falls back the same way, and is tried again after DEPLOY_TTL_MS.
 */
export function deployReader(
   rest,
   repoConfig,
   { read = readDeploy, now = Date.now, wait = sleep } = {}
) {
   let kept = null;
   let good = null;
   let running = null;
   const failed = error => failedRead(repoConfig, error, Math.floor(now() / 1000));
   const lastGood = () => (isFresh(good, STALE_MS, now()) ? { ...good.value, stale: true } : null);

   const start = async () => {
      const value = await read(rest, repoConfig).catch(() => failed(UNREAD));
      kept = { value, at: now() };
      if (!value.error) good = kept;
      running = null;
   };

   return async function get() {
      if (!isFresh(kept, DEPLOY_TTL_MS, now())) {
         running ??= Promise.race([start(), wait(DEPLOY_WAIT_MS)]);
         await running;
      }
      if (!isFresh(kept, DEPLOY_TTL_MS, now())) return lastGood() ?? failed(UNANSWERED);
      return (kept.value.error === UNREAD && lastGood()) || kept.value;
   };
}
