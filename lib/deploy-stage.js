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
 *   - every other merge into the deploy branch is on production;
 *   - the lock tag existing means the next deploy won't go out until
 *     someone unlocks.
 *
 * Nothing else is observable from GitHub: the dev and test servers update
 * from master outside it, and the repo's GitHub deployments are Vercel
 * previews. A repo with no configured tag gets no stage at all.
 */

/** A merge commit's or a squash merge's pull number, from its first line. */
export function pullNumberOf(message) {
   const first = String(message ?? '').split('\n')[0];
   const merge = /^Merge pull request #(\d+) from /.exec(first);
   if (merge) return Number(merge[1]);
   const squash = /\(#(\d+)\)\s*$/.exec(first);
   return squash ? Number(squash[1]) : null;
}

const toEpoch = iso => (iso ? Math.floor(Date.parse(iso) / 1000) : null);

/**
 * GitHub's compare (tag...branch) plus whether the lock tag exists -> the
 * deploy record for one repo. `undeployed` holds the pull numbers merged
 * into the branch since the tag; `complete` says the compare listed every
 * commit (GitHub stops at 250).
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
      pending_commits: compare.total_commits ?? commits.length,
      undeployed: [...undeployed].sort((a, b) => a - b),
      complete: commits.length >= (compare.total_commits ?? commits.length),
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
 * A pull that merged after the record was read is waiting: the record
 * hasn't seen it, so its absence from `undeployed` says nothing.
 */
export function deployStage(pull, info) {
   if (!info || info.error) return null;
   if (pull.base !== info.branch) return 'elsewhere';
   const waiting = info.locked ? 'locked' : 'waiting';
   if (pull.merged_at == null) return null;
   if (pull.merged_at > info.checked_at) return waiting;
   if (info.undeployed.includes(pull.number)) return waiting;
   if (info.complete) return 'deployed';
   // past 250 pending commits the list is cut short: what merged before the
   // deployed commit was made is in it, anything later could be either way
   return info.deployed_commit_at != null && pull.merged_at <= info.deployed_commit_at
      ? 'deployed'
      : null;
}

/** config `deploys` with each repo's defaults filled in. */
export function deployRepos(deploys = {}) {
   return Object.entries(deploys).map(([repo, c]) => ({
      repo,
      tag: c.tag ?? 'last-deploy',
      lockTag: c.lockTag ?? null,
      branch: c.branch ?? 'master',
   }));
}

/**
 * Read one repo's deploy record from GitHub: two GETs (a compare and, when
 * a lock tag is configured, that tag's ref). `rest` is octokit's REST
 * namespace (git-manager's `github`). A failure comes back as `{ error }`,
 * so one repo's trouble never blanks the rest.
 */
export async function readDeploy(rest, repoConfig, now = Math.floor(Date.now() / 1000)) {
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
      return deployInfo(repoConfig, compare, locked, now);
   } catch (err) {
      return {
         branch: repoConfig.branch,
         tag: repoConfig.tag,
         error: err.status === 404 ? `no ${repoConfig.tag} tag` : 'could not read GitHub',
         checked_at: now,
      };
   }
}
