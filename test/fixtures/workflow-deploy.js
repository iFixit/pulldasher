// A repo that deploys from GitHub Actions on every push to main, shaped like
// what GitHub answered for one on 2026-12-14 (GET /repos/{o}/{r}/commits and
// GET /repos/{o}/{r}/actions/runs?branch=main&event=push), with the names
// and messages made generic and only the fields pulldasher reads kept.
//
// Newest first, as GitHub lists them. Two deploy workflows are followed
// (web-deploy.yml by file, "Script deploy" by name); tests.yml is not one.

export const CHECKED = Date.parse('2026-12-14T19:00:00Z') / 1000;

const commit = (sha, message, date) => ({ sha, commit: { message, committer: { date } } });

export const COMMITS = [
   // merged seconds ago: its runs may not exist yet
   commit('c107', 'Tidy the footer (#107)', '2026-12-14T18:59:40Z'),
   // touched nothing a deploy workflow watches: live as soon as it merged
   commit('c106', 'Merge pull request #106 from acme/cron-only\n\nA cron script', '2026-12-14T18:00:00Z'),
   commit('c106b', 'Merge main into cron-only', '2026-12-14T17:55:00Z'),
   // one deploy still running
   commit('c102', 'Script: retry the sync (#102)', '2026-12-14T17:00:00Z'),
   // its web deploy failed and nothing later has gone out
   commit('c103', 'Web: new report page (#103)', '2026-12-14T16:00:00Z'),
   commit('c105', 'Web: fix the chart (#105)', '2026-12-14T15:00:00Z'),
   // its web deploy was canceled for #105's, which went out
   commit('c104', 'Web: copy edits (#104)', '2026-12-14T14:00:00Z'),
   commit('c101', 'Merge pull request #101 from acme/both\n\nBoth areas', '2026-12-14T13:00:00Z'),
   // older than the oldest run listed: the listing can't say
   commit('c100', 'Older change (#100)', '2026-12-10T09:00:00Z'),
];

const run = (head_sha, path, name, run_number, created_at, status, conclusion = null) => ({
   head_sha,
   path: `.github/workflows/${path}`,
   name,
   run_number,
   created_at,
   status,
   conclusion,
});

// GitHub had 2,500 such runs: this page is the newest of them, so it can't
// speak for a merge older than its oldest run.
export const RUNS = {
   total_count: 2500,
   workflow_runs: [
      run('c106', 'tests.yml', 'Test', 40, '2026-12-14T18:00:05Z', 'completed', 'failure'),
      run('c102', 'script-deploy.yml', 'Script deploy', 12, '2026-12-14T17:00:05Z', 'in_progress'),
      run('c102', 'tests.yml', 'Test', 39, '2026-12-14T17:00:05Z', 'completed', 'success'),
      run('c103', 'web-deploy.yml', 'Web deploy', 23, '2026-12-14T16:00:05Z', 'completed', 'failure'),
      run('c105', 'web-deploy.yml', 'Web deploy', 22, '2026-12-14T15:00:05Z', 'completed', 'success'),
      run('c104', 'web-deploy.yml', 'Web deploy', 21, '2026-12-14T14:00:05Z', 'completed', 'cancelled'),
      run('c101', 'web-deploy.yml', 'Web deploy', 20, '2026-12-14T13:00:05Z', 'completed', 'success'),
      run('c101', 'script-deploy.yml', 'Script deploy', 11, '2026-12-14T13:00:05Z', 'completed', 'success'),
      run('c101', 'tests.yml', 'Test', 38, '2026-12-14T13:00:05Z', 'completed', 'success'),
   ],
};

export const REPO = {
   repo: 'acme/tools',
   kind: 'workflows',
   workflows: ['web-deploy.yml', 'Script deploy'],
   branch: 'main',
};
