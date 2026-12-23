import gitManager, { apiUsage, observeRateLimit } from './git-manager.js';
import dbManager from './db-manager.js';
import utils from './utils.js';
import config from './config-loader.js';
import NotifyQueue from 'notify-queue';
import debug from './debug.js';
import Promise from 'bluebird';
import _ from 'underscore';
import { createPacer, noopPacer } from './pacer.js';
import graphqlPulls from './graphql-pulls.js';

const refreshDebug = debug('pulldasher:refresh');

/**
 * Build a refresh API over its own pair of serial queues. Bulk pull refreshes
 * read pulls a batch at a time over GraphQL (lib/graphql-pulls.js), each batch
 * waiting for `graphqlPacer`; everything else, and a pull GraphQL couldn't
 * answer for, goes over REST. The injected `pacer`
 * gates the *consumer* — the drain, where the API call actually spends quota
 * and reports the rate-limit headers — before each bulk work item. It defaults
 * to a no-op, so the server (webhook/socket refreshes and the startup open-pulls
 * refresh) runs unpaced. Only the CLI backfill bins pass a real pacer, and in
 * that process the consumer drains nothing but bulk, so parking it on a paced or
 * floor-paused slot starves nothing. Single-item webhook/socket refreshes push
 * straight through; the gate only fronts work items, never the batch-done
 * sentinel.
 */
export function createRefresh({ pacer = noopPacer, graphqlPacer = noopPacer } = {}) {
   // Queues for making all refreshes be synchronous, one at a time.
   const issueQueue = new NotifyQueue();
   const pullQueue = new NotifyQueue();

   issueQueue.pop(
      makeQueueConsumer(pacer, processIssueItem, {
         parseIssue: gitManager.parseIssue,
         updateAllIssueData: dbManager.updateAllIssueData,
      })
   );

   pullQueue.pop(
      makeQueueConsumer(pacer, processPullItem, {
         parse: gitManager.parse,
         updateAllPullData: dbManager.updateAllPullData,
      })
   );

   return {
      ///////   Issues   /////////

      issue: function refreshIssue(repo, number) {
         refreshDebug('refresh issue %s', number);
         return gitManager
            .getIssue(repo, number)
            .then(pushOnQueue(issueQueue))
            .catch(function (err) {
               // See refreshPull: getIssue's rejection lands here before
               // pushOnQueue ever runs. Log then rethrow for the same reasons.
               console.error(
                  'Failed to fetch issue %s in repo %s from the GitHub API: %s',
                  number,
                  repo,
                  (err && err.message) || err
               );
               throw err;
            });
      },

      allIssues: function refreshAllIssues(repos) {
         refreshDebug('refresh all issues');
         return utils
            .forEachRepo(repo => gitManager.getAllIssues(repo, pacer), {
               repos: repos,
            })
            .then(drainThrough(issueQueue));
      },

      /**
       * Refresh the issues in `repo` updated at or after `since` (an ISO
       * timestamp), or every issue when `since` is null. The Projects tab
       * reads a project issue's labels, assignee and state, so this is how
       * the server keeps them right when an `issues` webhook goes missing.
       * The report says how many it `refreshed`, so a caller can tell
       * whether anything changed.
       */
      issuesChangedSince: function refreshIssuesChangedSince(repo, since) {
         refreshDebug('refresh issues in %s changed since %s', repo, since || 'forever');
         return utils
            .forEachRepo(r => gitManager.getAllIssues(r, pacer, since), {
               repos: [{ name: repo }],
            })
            .then(result =>
               drainThrough(issueQueue)(result).then(report => ({
                  ...report,
                  refreshed: result.items.length,
               }))
            );
      },

      openIssues: function refreshOpenIssues(repos) {
         refreshDebug('refresh all open issues');
         return utils
            .forEachRepo(repo => gitManager.getOpenIssues(repo, pacer), {
               repos: repos,
            })
            .then(drainThrough(issueQueue));
      },

      ///////   Pulls   /////////

      pull: function refreshPull(repo, number, onFailure = null) {
         refreshDebug('refresh pull %s', number);
         return gitManager
            .getPull(repo, number)
            .then(pushOnQueue(pullQueue, onFailure))
            .catch(function (err) {
               // getPull's rejection (a dead/expired bot token, a 5xx, ...) lands
               // here before pushOnQueue ever runs -- log it so a single-item
               // refresh (webhook/socket) doesn't fail as a silent, invisible
               // unhandled rejection. Rethrown so callers with more context
               // (which action triggered this refresh) can log that too, and so
               // CLI bins that .done() this promise still crash loud on failure.
               console.error(
                  'Failed to fetch pull %s in repo %s from the GitHub API: %s',
                  number,
                  repo,
                  (err && err.message) || err
               );
               throw err;
            });
      },

      /**
       * Refresh `pulls` ({ repo, number }) in any repo, a GraphQL batch at a
       * time, each pull GraphQL can't answer for over REST. Each batch is
       * saved before the next is read; `onBatch({ repo, numbers, failed })`,
       * when given, is awaited after each. Resolves to `{ failedItems }`, a
       * pull GitHub can't find or refuses marked `unreachable`. Rejects only
       * when `onBatch` does.
       */
      numbers: (pulls, { onBatch } = {}) =>
         refreshNumbers(pullQueue, pacer, graphqlPacer, pulls, onBatch),

      /**
       * The numbers of the pulls in `repo` GitHub says changed since `since`
       * (unix seconds), paced like the batch reads. See
       * graphqlPulls.listUpdatedSince.
       */
      listUpdatedSince: (repo, since) =>
         graphqlPulls.listUpdatedSince(repo, since, { pacer: graphqlPacer }),

      allPulls: function refreshAllPulls(repos) {
         refreshDebug('refresh all pull');
         // bluebird's, for the bins' .done()
         return Promise.resolve(
            refreshListed(pullQueue, pacer, graphqlPacer, repos, ['OPEN', 'CLOSED', 'MERGED'], {
               keepListed: false,
            })
         ).then(({ failedRepos, failedItems }) => ({ failedRepos, failedItems }));
      },

      openPulls: function refreshOpenPulls(repos) {
         refreshDebug('refresh all open pulls');
         // bluebird's, for the bins' .done()
         return Promise.resolve(
            refreshListed(pullQueue, pacer, graphqlPacer, repos, ['OPEN'])
         ).then(result =>
            refreshStaleOpenPulls(
               pullQueue,
               pacer,
               graphqlPacer,
               result.listed,
               result.listedRepos
            ).then(stale => ({
               failedRepos: result.failedRepos.concat(stale.failedRepos),
               failedItems: result.failedItems.concat(stale.failedItems),
            }))
         );
      },

      /**
       * The cheap repair for lost webhooks: list each repo's open pulls
       * (about one API call per repo, per 30 pulls) and refresh only the ones
       * the DB has wrong. Open on GitHub but not in the DB means a lost
       * `opened` or `reopened`; open in the DB but gone from the listing means
       * a lost `closed`. openPulls repairs the same things but rereads every
       * open pull on the way (over GraphQL, about 20 points per 25 pulls), so
       * it runs only at startup.
       */
      reconcileOpenPulls: async function reconcileOpenPulls(repos) {
         refreshDebug('reconcile open pulls');
         const listedRepos = [];
         const listing = await utils.forEachRepo(
            repo =>
               gitManager.getOpenPulls(repo, pacer).then(pulls => {
                  listedRepos.push(repo);
                  return pulls;
               }),
            { repos: repos }
         );
         let missing = [];
         try {
            missing = findMissingOpenPulls(await dbManager.getOpenPullIds(), listing.items);
         } catch (err) {
            console.error('Failed to load open pulls from the DB: %s', (err && err.message) || err);
         }
         refreshDebug('refreshing %s pulls open on GitHub but not in the DB', missing.length);
         const report = await refreshNumbers(
            pullQueue,
            pacer,
            graphqlPacer,
            missing.map(pull => ({ repo: pull.base.repo.full_name, number: pull.number }))
         );
         const stale = await refreshStaleOpenPulls(
            pullQueue,
            pacer,
            graphqlPacer,
            listing.items,
            listedRepos
         );
         return {
            failedRepos: listing.failedRepos.concat(stale.failedRepos),
            failedItems: report.failedItems.concat(stale.failedItems),
         };
      },
   };
}

// The default instance is unpaced (no-op pacer): the server imports this for
// its startup open-pulls refresh and webhook/socket refreshes. The CLI backfill
// bins build their own paced instance via createPacedRefresh.
export default createRefresh();

const SWEEP_INTERVAL_MS = 20 * 60 * 1000;
// Search can index an update late: on 2026-09-30 a comment on iFixit/ops#1119
// took about 15 minutes to become findable by its updated_at. So each sweep
// reaches this far back into windows earlier sweeps covered, and skips hits it
// already re-read at the same updated_at, which keeps the overlap from costing
// re-reads.
const SWEEP_OVERLAP_MS = 60 * 60 * 1000;
// How far back the first sweep after a restart may reach. A day of changed
// pulls is a few hundred re-reads, well inside the hourly quota.
const SWEEP_MAX_CATCH_UP_MS = 24 * 60 * 60 * 1000;

/**
 * GitHub never resends a dropped webhook. Searching by owner also reaches repos
 * missing from config.repos, which the startup refresh skips.
 *
 * `lastSeen` is the newest pull `date_updated` (epoch seconds) the DB held at
 * boot, which is about when the previous run stopped hearing from GitHub.
 */
export function startRecentPullsSweep(refreshApi, repos, lastSeen = null) {
   const sweep = createRecentPullsSweep(refreshApi, repoOwners(repos), Date.now, lastSeen);
   const scheduleNext = () => setTimeout(() => sweep().then(scheduleNext), SWEEP_INTERVAL_MS);
   scheduleNext();
}

export function repoOwners(repos) {
   return _.uniq(repos.map(repo => repo.name.split('/')[0].toLowerCase()));
}

/**
 * The sweep never rejects. A failed search keeps its window for the next sweep.
 * A pull that fails to fetch, parse or save is logged and retried by the next
 * sweep that finds it.
 */
export function createRecentPullsSweep(refreshApi, owners, now = Date.now, lastSeen = null) {
   // The first sweep also covers a restart shorter than one interval. After a
   // longer outage it reaches back to `lastSeen`, but no further than a day.
   let lastStart = now() - SWEEP_INTERVAL_MS;
   if (lastSeen !== null) {
      lastStart = Math.max(now() - SWEEP_MAX_CATCH_UP_MS, Math.min(lastStart, lastSeen * 1000));
   }
   // `repo#number` -> the updated_at a hit had when the sweep last re-read it.
   const reread = new Map();
   return async function sweep() {
      const startedAt = now();
      const since = new Date(lastStart - SWEEP_OVERLAP_MS);
      let pulls = [];
      try {
         for (const owner of owners) {
            pulls = pulls.concat(await gitManager.searchUpdatedPulls(owner, since));
         }
      } catch (err) {
         console.error(
            'Failed to search for pulls updated since %s: %s',
            since.toISOString(),
            (err && err.message) || err
         );
         return;
      }
      const due = pulls.filter(pull => {
         const key = `${pull.repo}#${pull.number}`;
         return !reread.has(key) || reread.get(key) !== pull.updatedAt;
      });
      refreshDebug(
         'refreshing %s of %s pulls updated since %s',
         due.length,
         pulls.length,
         since.toISOString()
      );
      for (const { repo, number, updatedAt } of due) {
         // refreshApi.pull resolves even when the parse or save fails.
         let saved = true;
         await refreshApi.pull(repo, number, () => (saved = false)).then(
            () => saved && reread.set(`${repo}#${number}`, updatedAt),
            () => {}
         );
      }
      // A hit updated before this window only comes back with a new updated_at.
      for (const [key, updatedAt] of reread) {
         if (Date.parse(updatedAt) < since.getTime()) {
            reread.delete(key);
         }
      }
      lastStart = startedAt;
   };
}

/**
 * Build the refresh API a CLI backfill bin runs against. One per-process pacer
 * per budget (REST calls and GraphQL points)
 * is installed as a rate-limit observer on the GitHub client (so every
 * response's quota headers feed it) and threaded into the queue consumers, so
 * the whole bulk drain — the per-item fan-out, where the spend actually lands —
 * and the list pagination pace against the shared token's quota, reserving
 * headroom for the live server's webhook/socket refreshes (a separate process,
 * same token).
 */
export function createPacedRefresh() {
   const pacer = createPacer();
   const graphqlPacer = createPacer({ resource: 'graphql' });
   // the GraphQL pacer reads each query's rateLimit (lib/graphql-pulls.js)
   observeRateLimit(pacer);
   return createRefresh({ pacer, graphqlPacer });
}

/**
 * Build a queue pop consumer. The queue holds two kinds of entries: work items
 * `{ response, onFailure }` and a bare function batch-done sentinel (pushed
 * after a batch). A sentinel just runs and advances — never gated. For a work
 * item, await the pacer's slot *first* — the drain is where the API call spends
 * quota — then hand the unwrapped response, plus the item's own onFailure
 * collector, to the process function. onFailure rides on the item (not the
 * fixed deps) so it stays scoped to the run that enqueued it: a bulk run
 * collects its own failures, webhook/socket refreshes push null and don't
 * accumulate. A GraphQL record carries its own `parse` and isn't gated: its
 * batch waited for the GraphQL pacer when it was read.
 */
export function makeQueueConsumer(pacer, processItem, deps) {
   return async function (item, next) {
      if (typeof item === 'function') {
         item();
         return next();
      }
      // a GraphQL record brings its own parse, and its batch already waited
      // for the GraphQL pacer
      if (item.parse) {
         return processItem(item.response, next, {
            ...deps,
            parse: item.parse,
            onFailure: item.onFailure,
         });
      }
      await pacer.gate();
      processItem(item.response, next, { ...deps, onFailure: item.onFailure });
   };
}

/**
 * Returns a function that will:
 *    push its first argument to the specified Queue
 *    and return a promise that is fulfilled when the item is fully processed.
 *
 * Webhook and socket refreshes have no end-of-run report, so they attach no
 * failure collector; the recent-pulls sweep passes one to learn whether the
 * re-read saved. Single-item refreshes aren't quota-paced, so live traffic is
 * never delayed.
 */
function pushOnQueue(queue, onFailure = null) {
   return function (githubResponse) {
      return new Promise(function (resolve) {
         queue.push({ response: githubResponse, onFailure: onFailure });
         queue.push(resolve);
      });
   };
}

/**
 * Returns a function that will:
 *    push all the entries in the array (first argument) to the specified
 *    Queue and return a promise that is fulfilled when the items are fully
 *    processed.
 *
 * Each item carries the run's `onFailure` collector (null for single-item
 * webhook/socket refreshes), so a failed parse is recorded for that run's
 * end-of-run report. Enqueueing is unpaced — quota pacing happens at the
 * consumer (see createRefresh), so the queue can fill freely while the drain
 * spaces the actual API spend.
 */
function pushAllOnQueue(queue, onFailure) {
   return function (githubResponses) {
      return new Promise(function (resolve) {
         githubResponses.forEach(function (githubResponse) {
            queue.push({ response: githubResponse, onFailure: onFailure });
         });
         queue.push(resolve);
      });
   };
}

/**
 * For the bulk bin scripts: at the end of a run, re-report everything that
 * failed — repos that couldn't be fetched, plus individual issues/pulls that
 * couldn't be refreshed — and flag a non-zero exit, so a partial backfill isn't
 * mistaken for a complete one. The per-failure lines were already logged inline
 * mid-run; repeating them at the end (one per line, greppable) keeps them from
 * getting buried under thousands of debug lines.
 */
export function reportFailures({ failedRepos, failedItems }) {
   failedItems = failedItems || [];
   failedRepos.forEach(function (repo) {
      console.error('Skipped repo (could not fetch): %s', repo);
   });
   failedItems.forEach(function (item) {
      console.error('Failed to refresh %s #%s', item.repo, item.number);
   });
   if (failedRepos.length || failedItems.length) {
      console.error(
         'Backfill incomplete: %s repo(s) skipped, %s item(s) failed (listed above).',
         failedRepos.length,
         failedItems.length
      );
      process.exitCode = 1;
   }
}

/** For the bulk bins: what the run asked of GitHub. */
export function reportApiUsage() {
   const { rest, graphql, graphqlPoints } = apiUsage();
   console.log(
      'GitHub API use: %s REST calls, %s GraphQL queries costing %s points',
      rest,
      graphql,
      graphqlPoints
   );
}

/**
 * Bridges a forEachRepo result onto a queue: pushes the fetched items, waits
 * for them to drain, then resolves to `{ failedRepos, failedItems }` so the
 * bulk bin scripts can report (and exit non-zero on) both repos that couldn't
 * be fetched and items that couldn't be refreshed. `failedItems` is local to
 * this drain, so the live server's webhook refreshes never accumulate here.
 */
function drainThrough(queue) {
   return function ({ items, failedRepos }) {
      const failedItems = [];
      const onFailure = function (repo, number) {
         failedItems.push({ repo: repo, number: number });
      };
      return pushAllOnQueue(
         queue,
         onFailure
      )(items).then(function () {
         return { failedRepos: failedRepos, failedItems: failedItems };
      });
   };
}

/**
 * Refresh one issue. Collaborators (including the run's `onFailure` collector)
 * are injected so the failure path is testable. A transient parse/update error
 * is logged, recorded via `onFailure` (when present), and swallowed — we still
 * call next() so one bad issue can't abort the sweep (or, at runtime, crash the
 * server on a webhook refresh).
 */
export function processIssueItem(response, next, { parseIssue, updateAllIssueData, onFailure }) {
   refreshDebug('refreshing issue %s', response.number);
   return parseIssue(response)
      .then(updateAllIssueData)
      .then(function () {
         refreshDebug('done refreshing issue %s in repo %s', response.number, response.repo);
         next();
      })
      .catch(function (err) {
         console.error(
            'Failed to refresh issue %s in repo %s: %s',
            response.number,
            response.repo,
            (err && err.message) || err
         );
         if (onFailure) {
            onFailure(response.repo, response.number);
         }
         next();
      });
}

/**
 * Refresh one pull. See processIssueItem.
 */
export function processPullItem(response, next, { parse, updateAllPullData, onFailure }) {
   const repo = response.base && response.base.repo && response.base.repo.full_name;
   refreshDebug('refreshing pull %s in repo %s', response.number, repo);
   return parse(response)
      .then(updateAllPullData)
      .then(function () {
         refreshDebug('done refreshing pull %s', response.number);
         next();
      })
      .catch(function (err) {
         console.error(
            'Failed to refresh pull %s in repo %s: %s',
            response.number,
            repo,
            (err && err.message) || err
         );
         if (onFailure) {
            onFailure(repo, response.number);
         }
         next();
      });
}

/**
 * Skips repos whose listing failed, which proves nothing about their pulls.
 * Repo names compare case-insensitively, like GitHub's.
 */
export function findStaleOpenPulls(dbOpenPulls, listedPulls, listedRepos) {
   const key = (repo, number) => repo.toLowerCase() + '#' + number;
   const listed = new Set(listedPulls.map(pull => key(pull.base.repo.full_name, pull.number)));
   const repos = new Set(listedRepos.map(repo => repo.toLowerCase()));
   return dbOpenPulls.filter(
      pull => repos.has(pull.repo.toLowerCase()) && !listed.has(key(pull.repo, pull.number))
   );
}

/**
 * The listed open pulls the DB doesn't hold as open: new or reopened pulls
 * whose webhook never arrived. Repo names compare case-insensitively.
 */
export function findMissingOpenPulls(dbOpenPulls, listedPulls) {
   const key = (repo, number) => repo.toLowerCase() + '#' + number;
   const known = new Set(dbOpenPulls.map(pull => key(pull.repo, pull.number)));
   return listedPulls.filter(pull => !known.has(key(pull.base.repo.full_name, pull.number)));
}

/**
 * The repos the DB holds open pulls in that the caller didn't try to list: org
 * repos left out of `config.repos`, whose pulls arrive by webhook only.
 */
export function findUnlistedRepos(dbOpenPulls, triedRepos) {
   const tried = new Set(triedRepos.map(repo => repo.toLowerCase()));
   const unlisted = new Map();
   dbOpenPulls.forEach(({ repo }) => {
      if (!tried.has(repo.toLowerCase()) && !unlisted.has(repo.toLowerCase())) {
         unlisted.set(repo.toLowerCase(), repo);
      }
   });
   return [...unlisted.values()];
}

/**
 * A closed pull never appears in the open-pulls listing, so one whose close webhook
 * was lost stays open in the DB until refetched. Repos outside `config.repos` get
 * listed here too, or a lost close there stays open forever. Resolves to the
 * repos it couldn't list and the pulls it couldn't refresh. Never rejects:
 * app.js ignores it.
 */
async function refreshStaleOpenPulls(queue, pacer, graphqlPacer, listedPulls, listedRepos) {
   let dbOpenPulls;
   try {
      dbOpenPulls = await dbManager.getOpenPullIds();
   } catch (err) {
      console.error('Failed to load open pulls from the DB: %s', (err && err.message) || err);
      return { failedRepos: [], failedItems: [] };
   }
   // Callers only list config.repos, so every other repo gets listed here.
   const unlisted = findUnlistedRepos(
      dbOpenPulls,
      config.repos.map(repo => repo.name)
   );
   let failedRepos = [];
   if (unlisted.length) {
      listedRepos = listedRepos.slice();
      const extra = await utils.forEachRepo(
         repo =>
            gitManager.getOpenPulls(repo, pacer).then(pulls => {
               listedRepos.push(repo);
               return pulls;
            }),
         { repos: unlisted.map(name => ({ name })) }
      );
      listedPulls = listedPulls.concat(extra.items);
      failedRepos = extra.failedRepos;
   }
   const stale = findStaleOpenPulls(dbOpenPulls, listedPulls, listedRepos);
   refreshDebug('refreshing %s pulls open in the DB but not on GitHub', stale.length);
   const report = await refreshNumbers(queue, pacer, graphqlPacer, stale);
   return { failedRepos, failedItems: report.failedItems };
}

/**
 * List the pulls in `states` in each repo over GraphQL, saving each batch
 * before reading the next. Resolves to the usual report plus `listed`, every
 * pull read (shaped like pulls.list items, for findStaleOpenPulls; left empty
 * with `keepListed: false`, for a full-history run nobody reads it after), and
 * `listedRepos`, the repos read to the end.
 */
async function refreshListed(queue, pacer, graphqlPacer, repos, states, { keepListed = true } = {}) {
   const listed = [];
   const listedRepos = [];
   const failedItems = [];
   const onFailure = (repo, number) => failedItems.push({ repo, number });
   const result = await utils.forEachRepo(
      repo =>
         graphqlPulls
            .listPulls(repo, {
               states,
               pacer: graphqlPacer,
               onPage: page => {
                  if (keepListed) {
                     page.records.forEach(record => listed.push(record.githubPull));
                     page.fallbacks.forEach(({ repo, number }) =>
                        listed.push({ number, base: { repo: { full_name: repo } } })
                     );
                  }
                  // a node GraphQL answered null for, with no number to retry
                  for (let i = 0; i < page.dropped; i++) onFailure(repo, 'unknown');
                  return savePage(queue, pacer, page, onFailure);
               },
            })
            .then(() => {
               listedRepos.push(repo);
               return [];
            }),
      { repos: repos }
   );
   return { failedRepos: result.failedRepos, failedItems, listed, listedRepos };
}

/**
 * A failed request that won't go better on a retry: GitHub can't find the
 * pull or repo, or refuses the token (a 403 that isn't a rate limit).
 */
export function isUnreachable(err) {
   if (!err) return false;
   if (err.unreachable) return true;
   const status = err.status;
   return (
      status === 404 ||
      status === 410 ||
      status === 451 ||
      (status === 403 && !/rate limit/i.test(err.message || ''))
   );
}

/**
 * Refresh `pulls` ({ repo, number }), a GraphQL batch at a time per repo,
 * saving each batch before reading the next, so a run over thousands of pulls
 * holds one batch at a time. Resolves to `{ failedItems }`; rejects only when
 * `onBatch` does.
 */
async function refreshNumbers(queue, pacer, graphqlPacer, pulls, onBatch) {
   const failedItems = [];
   const onFailure = (repo, number, err) => {
      const item = { repo, number };
      if (err && err.status !== undefined) item.status = err.status;
      if (isUnreachable(err)) item.unreachable = true;
      failedItems.push(item);
   };
   const byRepo = new Map();
   for (const { repo, number } of pulls) {
      if (!byRepo.has(repo)) byRepo.set(repo, []);
      byRepo.get(repo).push(number);
   }
   for (const [repo, numbers] of byRepo) {
      for (let i = 0; i < numbers.length; i += graphqlPulls.BATCH_SIZE) {
         const batch = numbers.slice(i, i + graphqlPulls.BATCH_SIZE);
         const before = failedItems.length;
         const page = await graphqlPulls.getPulls(repo, batch, { pacer: graphqlPacer });
         await savePage(queue, pacer, page, onFailure);
         if (onBatch) {
            await onBatch({ repo, numbers: batch, failed: failedItems.slice(before) });
         }
      }
   }
   return { failedItems };
}

/**
 * Save a batch read over GraphQL: its records through `queue`, and each pull
 * GraphQL couldn't answer for over REST, as before. Resolves once all of it
 * has been saved or reported to `onFailure`.
 */
async function savePage(queue, pacer, { records, fallbacks }, onFailure) {
   const responses = [];
   for (const { repo, number } of fallbacks) {
      await pacer.gate();
      try {
         responses.push(await gitManager.getPull(repo, number));
      } catch (err) {
         console.error(
            'Failed to fetch pull %s in repo %s from the GitHub API: %s',
            number,
            repo,
            (err && err.message) || err
         );
         onFailure(repo, number, err);
      }
   }
   await new Promise(resolve => {
      records.forEach(record =>
         queue.push({
            response: record.githubPull,
            parse: () => graphqlPulls.parse(record),
            onFailure,
         })
      );
      responses.forEach(response => queue.push({ response, onFailure }));
      queue.push(resolve);
   });
}
