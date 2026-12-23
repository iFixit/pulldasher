import { Octokit } from '@octokit/rest';
import { throttling } from '@octokit/plugin-throttling';
import { retry } from '@octokit/plugin-retry';
import config from './config-loader.js';
import Promise from 'bluebird';
import _ from 'underscore';
import db from './db.js';
import debug from './debug.js';
import utils from './utils.js';
import Pull from '../models/pull.js';
import Issue from '../models/issue.js';
import Comment from '../models/comment.js';
import Review from '../models/review.js';
import Label from '../models/label.js';
import Status from '../models/status.js';
import Signature from '../models/signature.js';
import getLogin from './get-user-login.js';
import { noopPacer } from './pacer.js';
import { stampSurvivesBaseMerges } from './base-merge.js';
import { inputHints, rememberHints, recalledHints } from './input-hints.js';
import { DEFAULT_PROJECT_PREFIX } from '../shared/dist/index.js';

const MyOctokit = Octokit.plugin(throttling, retry);
const gitDebug = debug('pulldasher:github');

const github = new MyOctokit({
   auth: config.github.token,
   // Auto-retry transient 5xx/network failures (the throttle plugin only covers
   // rate limits); the long bulk backfills make thousands of calls, so a single
   // transient error shouldn't abort the sweep before it can be reissued. Note:
   // the count goes under `retry`, not `request` — `request: { retries }` forces
   // retries on every status, bypassing plugin-retry's doNotRetry (4xx) list.
   retry: { retries: 5 },
   throttle: {
      onRateLimit: (retryAfter, options) => {
         github.log.warn(`Request quota exhausted for request ${options.method} ${options.url}`);

         // Retry five times after hitting a rate limit error, then give up
         if (options.request.retryCount <= 5) {
            github.log.debug(`Retrying after ${retryAfter} seconds!`);
            return true;
         }
      },
      onSecondaryRateLimit: (retryAfter, options) => {
         // does not retry, only logs a warning
         github.log.warn(
            `SecondaryRateLimit detected for request ${options.method} ${options.url}`
         );
      },
      onAbuseLimit: (retryAfter, options) => {
         // does not retry, only logs a warning
         github.log.warn(`Abuse detected for request ${options.method} ${options.url}`);
      },
   },
});

// plugin-retry retries transient 5xx/network errors silently (no log of its
// own), so a real blip during a long backfill would otherwise leave no trace.
// Surface those attempts under pulldasher:github. We only log transient errors
// (5xx / network) — the throttle plugin already logs 4xx rate limits — and
// rethrow untouched so plugin-retry's retry logic is unaffected.
github.hook.error('request', (error, options) => {
   const status = error.status;
   if (status === undefined || status >= 500) {
      gitDebug(
         'Transient request error on %s %s (status %s), attempt %s',
         options.method,
         options.url,
         status === undefined ? 'network' : status,
         (options.request.retryCount || 0) + 1
      );
   }
   throw error;
});

/**
 * Feed pacers the quota headers from every GitHub response, so they can pace
 * bulk work against real consumption — crucially the per-pull/issue fan-out
 * deep in `parse`/`parseIssue`, which is the bulk of a REST backfill's spend
 * and which the caller can't see to observe itself. The CLI backfill bins call
 * this at startup with their pacers, and the server with the pacer "Refresh
 * all" waits on; the webhook/socket responses observed are never paced
 * themselves. Each pacer keeps only its own budget's headers (pacer.js).
 *
 * The hooks are installed once per process and feed every pacer passed in, so
 * a pacer passed twice is still fed once per response.
 */
const rateLimitObservers = new Set();
export function observeRateLimit(pacer) {
   if (rateLimitObservers.size === 0) {
      github.hook.after('request', response => {
         rateLimitObservers.forEach(observer => observer.observe(response.headers));
      });
      github.hook.error('request', error => {
         // A failed response still reports the current quota.
         const headers = error.response && error.response.headers;
         rateLimitObservers.forEach(observer => observer.observe(headers));
         throw error;
      });
   }
   rateLimitObservers.add(pacer);
}

/**
 * What this process has asked of GitHub: REST calls, GraphQL queries and the
 * GraphQL points those cost (lib/graphql-pulls.js adds the points from each
 * query's rateLimit). The backfill bins print it when they finish.
 */
const usage = { rest: 0, graphql: 0, graphqlPoints: 0 };
github.hook.before('request', options => {
   if (String(options.url) === '/graphql') usage.graphql++;
   else usage.rest++;
});
export function apiUsage() {
   return { ...usage };
}
export function addGraphqlPoints(points) {
   usage.graphqlPoints += Number(points) || 0;
}

// The login pulldasher's own API token authenticates as. Never changes for
// the life of the process, so fetched once via users.getAuthenticated and
// memoized -- every later caller (a full refresh deriving review_requests, a
// review_requested/removed webhook) reuses the same promise. Used to tell a
// pulldasher-initiated claim (requestReviewer/removeReviewer, made with this
// same token) apart from a login's own GitHub-UI self-request: both count as
// `self`, but only the latter has actor === requested reviewer.
let botLoginPromise = null;
export function getBotLogin() {
   if (!botLoginPromise) {
      botLoginPromise = logErrors(
         githubRest.users.getAuthenticated().then(res => getLogin(res.data)),
         'Getting the authenticated (bot) user'
      ).catch(err => {
         // A single bad lookup shouldn't wedge every later self/bot check --
         // fall back to null, which just makes deriveReviewRequests treat every
         // request as not-bot (self only via an actual self-request). But this
         // lookup failing at startup is also the strongest available signal
         // that the bot's GitHub token is invalid/expired: sockets stay
         // healthy and webhook-driven DB updates keep flowing regardless (they
         // don't need this token), so every subsequent live-API refresh
         // (claim/release review, synchronize reconciliation, edited-comment
         // refreshes) would otherwise fail with zero operator-visible signal.
         // Surface it loudly; still non-fatal so startup completes.
         console.error(
            'Could not determine bot login -- likely cause: the bot GitHub ' +
               'token (config.github.token) is invalid or expired. Bot-detection ' +
               'will degrade (self-claims may misclassify), and live-API ' +
               'refreshes (claim/release review, synchronize reconciliation, ' +
               'edited-comment refreshes) will silently fail until it is ' +
               'rotated. Underlying error: %s',
            (err && err.message) || err
         );
         return null;
      });
   }
   return botLoginPromise;
}

const githubRest = github.rest;

export default {
   github: githubRest,

   getBotLogin,

   getCommit,

   // on the object too, so tests can stand in for GitHub (lib/work.js)
   graphql,

   /**
    * Returns a promise which resolves to a GitHub API response to
    * a query for a particular Pull Request.
    */
   getPull: function (repo, number) {
      return logErrors(
         githubRest.pulls.get(params({ pull_number: number }, repo)).then(res => res.data),
         'Getting pull %s',
         number
      );
   },

   /**
    * Get all *open* pull requests for a repo.
    *
    * Returns a promise which resolves to an array of all open pull requests
    */
   getOpenPulls: function (repo, pacer = noopPacer) {
      return logErrors(
         pacedPaginate(githubRest.pulls.list, params({ state: 'open' }, repo), pacer),
         'Getting open pulls in repo %s',
         repo
      );
   },

   /**
    * Resolves to `{ repo, number, updatedAt }` for the pulls, open or closed,
    * updated at or after `since` in any repo `owner` holds, configured or not.
    * Search returns at most 1,000 and can time out partway; what it did return
    * still comes back, newest update first, and the log says it isn't all.
    */
   searchUpdatedPulls: async function (owner, since) {
      const updatedSince = since.toISOString().slice(0, 19) + 'Z';
      let total = 0;
      let timedOut = false;
      const items = await logErrors(
         github.paginate(
            githubRest.search.issuesAndPullRequests,
            {
               q: `user:${owner} is:pr updated:>=${updatedSince}`,
               sort: 'updated',
               order: 'desc',
               per_page: 100,
            },
            ({ data }) => {
               total = data.total_count;
               timedOut = timedOut || data.incomplete_results;
               return data;
            }
         ),
         'Searching pulls in %s updated since %s',
         owner,
         updatedSince
      );
      if (timedOut || items.length < total) {
         console.error(
            'GitHub search returned only %s of %s pulls updated in %s since %s%s',
            items.length,
            total,
            owner,
            updatedSince,
            timedOut ? ' (it timed out)' : ''
         );
      }
      return items.map(item => ({
         // Search results carry only the API URL, .../repos/owner/repo
         repo: item.repository_url.split('/').slice(-2).join('/'),
         number: item.number,
         updatedAt: item.updated_at,
      }));
   },

   /**
    * Get *all* pull requests for a repo.
    *
    * Returns a promise which resolves to an array of all pull requests
    */
   getAllPulls: function (repo, pacer = noopPacer) {
      return logErrors(
         pacedPaginate(githubRest.pulls.list, params({ state: 'all' }, repo), pacer),
         'Getting all pulls in repo %s',
         repo
      );
   },

   /**
    * What "Refresh all" compares with the board, for every open pull in
    * `repo` and every pull there updated since `closedSince` (a Date) and
    * closed: number, state, updatedAt and, for open pulls, the head, draft,
    * mergeable state, labels, comment and review counts. GraphQL, because one call returns
    * 100 pulls with their counts, and its points come from a separate hourly
    * budget from the REST calls the webhooks spend.
    */
   getPullsToCompare: async function (repo, closedSince) {
      const [owner, name] = parseRepo(repo);
      const open = { nodes: [], more: true, cursor: null };
      const closed = { nodes: [], more: true, cursor: null };
      // the first call reads both lists; later ones only the one with more
      while (open.more || closed.more) {
         const { repository } = await github.graphql(PULLS_TO_COMPARE_QUERY, {
            owner,
            name,
            withOpen: open.more,
            openCursor: open.cursor,
            withClosed: closed.more,
            closedCursor: closed.cursor,
         });
         if (open.more) {
            takePage(open, repository.open, () => true);
         }
         if (closed.more) {
            takePage(
               closed,
               repository.closed,
               node => Date.parse(node.updatedAt) >= closedSince.getTime()
            );
         }
      }
      return open.nodes
         .map(node => {
            const head = node.commits.nodes[0];
            return {
               repo,
               number: node.number,
               state: 'open',
               updatedAt: node.updatedAt,
               draft: node.isDraft,
               mergeable: node.mergeable,
               headSha: node.headRefOid,
               headCommittedAt:
                  head && head.commit.oid === node.headRefOid ? head.commit.committedDate : null,
               labels: node.labels.nodes.map(label => label.name),
               comments: node.comments.totalCount,
               reviews: node.reviews.totalCount,
            };
         })
         .concat(
            closed.nodes.map(node => ({
               repo,
               number: node.number,
               state: 'closed',
               updatedAt: node.updatedAt,
               closedAt: node.closedAt,
            }))
         );
   },

   /**
    * Best-effort: request `login` as a reviewer on a pull. Fires as the bot
    * token — pulldasher keeps no per-user GitHub token — so GitHub records the
    * request as added by the app account, with `login` as the requested
    * reviewer. Never rejects: a claim must still succeed locally even when
    * GitHub refuses the request (422 when the claimer is the PR author, or when
    * the login can't be a reviewer on that repo). Returns a promise that always
    * resolves.
    */
   requestReviewer: function (repo, number, login) {
      if (!login) {
         return Promise.resolve();
      }
      return githubRest.pulls
         .requestReviewers(params({ pull_number: number, reviewers: [login] }, repo))
         .then(
            function () {
               gitDebug('Requested %s as reviewer on %s#%s', login, repo, number);
            },
            function (err) {
               gitDebug(
                  'Could not request %s as reviewer on %s#%s: %s',
                  login,
                  repo,
                  number,
                  (err && err.status) || (err && err.message) || err
               );
            }
         );
   },

   /**
    * Best-effort inverse of requestReviewer: drop `login`'s review request when
    * a claim is released, so passing on a dealt pull (or releasing a claim)
    * doesn't leave an orphan review request on GitHub. Never rejects — a "not
    * currently requested" response is expected and ignored.
    */
   removeReviewer: function (repo, number, login) {
      if (!login) {
         return Promise.resolve();
      }
      return githubRest.pulls
         .removeRequestedReviewers(params({ pull_number: number, reviewers: [login] }, repo))
         .then(
            function () {
               gitDebug('Removed %s review request on %s#%s', login, repo, number);
            },
            function (err) {
               gitDebug(
                  'Could not remove %s review request on %s#%s: %s',
                  login,
                  repo,
                  number,
                  (err && err.status) || (err && err.message) || err
               );
            }
         );
   },

   /**
    * Get an issue for a repo.
    *
    * Returns a promise which resolves to a github issue
    */
   getIssue,

   /**
    * Get all open issues for a repo.
    *
    * Returns a promise which resolves to an array of all open issues
    */
   getOpenIssues: function (repo, pacer = noopPacer) {
      const searchParams = params({ state: 'open' }, repo);
      return logErrors(
         pacedPaginate(githubRest.issues.listForRepo, searchParams, pacer)
            .then(filterOutPulls)
            .then(addRepo(searchParams)),
         'Getting open issues in repo %s',
         repo
      );
   },

   /**
    * Get *all* issues for a repo, or only those updated at or after `since`
    * (an ISO timestamp) when one is given.
    *
    * Returns a promise which resolves to an array of all issues
    */
   getAllIssues: function (repo, pacer = noopPacer, since = null) {
      const searchParams = params(since ? { state: 'all', since } : { state: 'all' }, repo);
      return logErrors(
         pacedPaginate(githubRest.issues.listForRepo, searchParams, pacer)
            .then(filterOutPulls)
            .then(addRepo(searchParams)),
         'Getting all issues in repo %s',
         repo
      );
   },

   /**
    * Takes a promise that resolves to a GitHub pull request API response,
    * parses it, and returns a promise that resolves to a Pull objects.
    */
   parse: function (githubPull) {
      gitDebug(
         'Getting all information for pull %s in repo %s',
         githubPull.number,
         githubPull.base.repo.full_name
      );
      // We've occasionally noticed a null pull body, so lets fix it upfront
      // before errors happen.
      githubPull.body = githubPull.body || '';

      var repo = githubPull.base.repo.full_name;

      // pulls.list items carry no additions/deletions/changed_files — only
      // pulls.get and webhook payloads do — so the bulk open-pulls refresh
      // used to REPLACE good sizes with NULL and the board showed "size
      // unknown". When the stats are missing, fetch the full pull once and
      // graft them on; a payload that already has them costs nothing extra.
      var diffStats =
         githubPull.additions === undefined
            ? githubRest.pulls
                 .get(params({ pull_number: githubPull.number }, repo))
                 .then(res => res.data)
            : Promise.resolve(githubPull);

      var reviewComments = getPullReviewComments(repo, githubPull.number);
      var comments = getIssueComments(repo, githubPull.number);
      var headCommit = getCommit(repo, githubPull.head.sha);
      var commitStatuses = getCommitStatuses(repo, githubPull.head.sha);
      var jobRuns = getCheckRuns(repo, githubPull.head.sha);
      var events = getIssueEvents(repo, githubPull.number);
      var reviews = getReviews(repo, githubPull.number);
      // Resolved (and cached) once per process; threaded through so
      // deriveReviewRequests can tell a pulldasher claim apart from a
      // GitHub-UI self-request.
      var botLogin = getBotLogin();

      return Promise.all([
         reviewComments,
         comments,
         headCommit,
         commitStatuses,
         jobRuns,
         events,
         reviews,
         botLogin,
         diffStats,
      ]).then(function (results) {
         return assemblePull(githubPull, {
            reviewComments: results[0],
            comments: results[1],
            headCommit: results[2],
            commitStatuses: results[3],
            jobRuns: results[4],
            events: results[5],
            reviews: results[6],
            botLogin: results[7],
            fullPull: results[8],
            loadCommits: () => getPullCommitsMemo(repo, githubPull.number, githubPull.head.sha),
            loadFilePaths: () => getPullFilePaths(repo, githubPull.number),
         });
      });
   },

   assemblePull,

   /**
    * Takes a GitHub issue API response
    * parses it, and returns a promise that resolves to an Issue object.
    */
   parseIssue: function (ghIssue) {
      gitDebug('Getting all information for issue %s in repo %s', ghIssue.number, ghIssue.repo);
      return getIssueEvents(ghIssue.repo, ghIssue.number).then(function (events) {
         // Array of Label objects.
         // Note: using the repo name from the config for now until we support
         // multiple repos. The ghIssue object doesn't contain the repo name.
         var labels = getLabelsFromEvents(events, ghIssue);

         // The issue object has no assignment timestamp; derive it from events.
         ghIssue.date_assigned = getAssignedDateFromEvents(events, ghIssue);

         // only a project's issue shows its fields, so only it pays the call
         // a failed read (logged by getIssueFields) keeps the stored fields, so
         // the title, state and labels still refresh
         const fields = isProjectIssue(labels)
            ? getIssueFields(ghIssue.repo, ghIssue.number).catch(() =>
                 storedIssueFields(ghIssue.repo, ghIssue.number)
              )
            : null;
         return Promise.resolve(fields).then(function (found) {
            ghIssue.fields = found;
            return Issue.getFromGH(ghIssue, labels);
         });
      });
   },
};

/**
 * Build a Pull from a REST-shaped pull and everything fetched for it. parse
 * fills `fetched` from the REST API, one call per list; lib/graphql-pulls.js
 * fills it from a batched GraphQL query, shaped the same, so both paths write
 * the same rows. `loadCommits` and `loadFilePaths` are called only when
 * needed: the commits when a stamp predates the head of an open pull, the
 * files when the stored input hints are for another head.
 */
export async function assemblePull(githubPull, fetched) {
   var repo = githubPull.base.repo.full_name;
   var reviewComments = fetched.reviewComments,
      comments = fetched.comments,
      headCommit = fetched.headCommit,
      commitStatuses = fetched.commitStatuses,
      jobRuns = fetched.jobRuns,
      events = fetched.events,
      reviews = fetched.reviews,
      botLogin = fetched.botLogin,
      fullPull = fetched.fullPull;

   // graft the fields a list item lacks (diff stats + mergeable, see
   // diffStats in parse). Omitting mergeable here re-writes it as NULL on
   // every bulk/list refresh, so derive()'s `mergeable === false` never
   // matches and a genuinely-conflicted PR reads as ready-to-merge.
   githubPull.additions = fullPull.additions;
   githubPull.deletions = fullPull.deletions;
   githubPull.changed_files = fullPull.changed_files;
   githubPull.mergeable = fullPull.mergeable;

   // Array of Signature objects.
   var commentSignatures = comments.reduce(function (sigs, comment) {
      var commentSigs = Signature.parseComment(comment, repo, githubPull.number);

      return sigs.concat(commentSigs);
   }, []);

   var signatures = reviews.reduce(function (sigs, review) {
      var reviewSigs = Signature.parseReview(review, repo, githubPull.number);

      return sigs.concat(reviewSigs);
   }, commentSignatures);

   // Signoffs from before the most recent commit are no longer active.
   //
   // Exception: a CR derived from a GitHub native "Approve" review. GitHub
   // carries an approval over a clean master merge (it dismisses the review
   // only when the diff actually changes), so its `submitted_at` legitimately
   // predates the merge commit. GitHub is the source of truth here: if the
   // review is still APPROVED at refresh time, parseReview synthesized this
   // signature, which means the approval is still valid. Re-applying the
   // commit-date check would drop approvals GitHub deliberately kept.
   var headCommitDate = new Date(headCommit.commit.committer.date);
   var predatesHead = signature =>
      (signature.data.type === 'CR' || signature.data.type === 'QA') &&
      !signature.data.fromGithubApproval &&
      new Date(signature.data.created_at) < headCommitDate;
   // A stamp also stays when every commit since is a merge of the base
   // branch into the PR (GitHub keeps approvals across one). The commit
   // list costs a call, so only ask for an open pull whose newest stamp
   // (per person and kind) predates the head. A failed fetch reads as no
   // commits: the stamps are dropped, as before this check existed.
   var newestStamps = new Map();
   signatures.forEach(function (signature) {
      var k = signature.data.type + ':' + signature.data.user.login;
      var best = newestStamps.get(k);
      if (!best || signature.data.created_at > best.data.created_at) {
         newestStamps.set(k, signature);
      }
   });
   var commits = [];
   if (githubPull.state === 'open' && [...newestStamps.values()].some(predatesHead)) {
      try {
         commits = await fetched.loadCommits();
      } catch (err) {
         console.error('Listing commits failed for %s#%s: %s', repo, githubPull.number, err);
      }
   }
   signatures.forEach(function (signature) {
      if (
         predatesHead(signature) &&
         !stampSurvivesBaseMerges(
            new Date(signature.data.created_at),
            commits,
            githubPull.base.ref
         )
      ) {
         signature.data.active = false;
      }
   });

   // Which areas the diff touches, refetched only when the head moved
   // since the stored hints were computed. A failed fetch leaves the
   // stored hints as they were.
   if (githubPull.state === 'open') {
      var hints = recalledHints(repo, githubPull.number, githubPull.head.sha);
      if (!hints) {
         try {
            hints = inputHints(await fetched.loadFilePaths());
            rememberHints(repo, githubPull.number, githubPull.head.sha, hints);
         } catch (err) {
            console.error('Listing files failed for %s#%s: %s', repo, githubPull.number, err);
            hints = undefined;
         }
      }
      if (hints) githubPull.input_hints = hints;
   }

   // Array of Comment objects.
   comments = comments.map(function (commentData) {
      commentData.number = githubPull.number;
      commentData.repo = repo;
      commentData.type = 'issue';

      return new Comment(commentData);
   });

   // Array of Comment objects.
   comments = comments.concat(
      reviewComments.map(function (commentData) {
         commentData.number = githubPull.number;
         commentData.repo = repo;
         commentData.type = 'review';

         return new Comment(commentData);
      })
   );

   reviews = reviews.map(function (reviewData) {
      reviewData.number = githubPull.number;
      reviewData.repo = repo;

      return new Review(reviewData);
   });

   let statuses = commitStatuses.map(function (commitStatus) {
      let state = commitStatus.state;
      let desc = commitStatus.description;
      let url = commitStatus.target_url;
      let context = commitStatus.context;

      return new Status({
         repo: repo,
         sha: githubPull.head.sha,
         state: state,
         description: desc,
         target_url: url,
         context: context,
         started_at: commitStatus.created_at,
         completed_at: state == 'pending' ? null : commitStatus.updated_at,
      });
   });

   let checks = jobRuns.map(function (jobRun) {
      let conclusion = jobRun.conclusion || jobRun.status;
      let state = utils.mapCheckToStatus(conclusion);
      let desc = conclusion;
      let url = jobRun.html_url;
      let context = jobRun.name;

      return new Status({
         repo: repo,
         sha: githubPull.head.sha,
         state: state,
         description: desc,
         target_url: url,
         context: context,
         started_at: jobRun.started_at,
         completed_at: jobRun.completed_at,
      });
   });

   let allCommitStatuses = statuses.concat(checks);

   // Array of Label objects. The pull carries the same labels as its
   // issue, so there's no issues.get call for them.
   const labels = getLabelsFromEvents(events, {
      number: githubPull.number,
      repo: repo,
      labels: githubPull.labels,
   });

   // Array of { login, at, self }, one per current requested_reviewers
   // entry -- see deriveReviewRequests.
   const requestedReviewerLogins = (githubPull.requested_reviewers || []).map(getLogin);
   const reviewRequests = deriveReviewRequests(events, requestedReviewerLogins, botLogin);

   // the head commit's time stands in for the last push, a real sign
   // of work that GitHub's updated_at can't give: a label edit moves that
   githubPull.date_pushed = headCommit.commit.committer.date;

   const pull = Pull.fromGithubApi(
      githubPull,
      signatures,
      comments,
      reviews,
      allCommitStatuses,
      labels,
      reviewRequests
   );
   return pull;
}

/** The fields saved for an issue, as getIssueFields gives them; null when
 * it has none yet (or the read fails too). */
function storedIssueFields(repo, number) {
   return Promise.resolve(
      db.query(
         'SELECT `field_start`, `field_target`, `field_priority` FROM `issues` WHERE `repo` = ? AND `number` = ?',
         [repo, number]
      )
   )
      .then(([row]) =>
         row
            ? { start: row.field_start, target: row.field_target, priority: row.field_priority }
            : null
      )
      .catch(() => null);
}

/** Whether an issue's labels make it a project's issue (lib/projects.js). */
function isProjectIssue(labels) {
   if (!config.projects) return false;
   const prefix = config.projects.labelPrefix || DEFAULT_PROJECT_PREFIX;
   return labels.some(label => label.data.title.startsWith(prefix));
}

// GitHub's org-wide issue fields live only in GraphQL. Dates come back as a
// day; a single-select as its option's name.
const ISSUE_FIELDS_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
   repository(owner: $owner, name: $name) {
      issue(number: $number) {
         issueFieldValues(first: 25) {
            nodes {
               ... on IssueFieldDateValue { value field { ... on IssueFieldDate { name } } }
               ... on IssueFieldSingleSelectValue {
                  name
                  field { ... on IssueFieldSingleSelect { name } }
               }
            }
         }
      }
   }
}`;

const DAY_STRING = /^\d{4}-\d{2}-\d{2}/;

/**
 * An issue's Start date, Target date and Priority fields, the ones every
 * organization starts with, as { start, target, priority }: the days as
 * YYYY-MM-DD, the priority lowercased, null for one not set. Other fields
 * are left out.
 */
export function fieldsFromNodes(nodes) {
   const out = { start: null, target: null, priority: null };
   for (const node of nodes || []) {
      const field = String((node && node.field && node.field.name) || '').toLowerCase();
      const day = DAY_STRING.test(node.value || '') ? node.value.slice(0, 10) : null;
      if (field === 'start date') out.start = day;
      else if (field === 'target date') out.target = day;
      else if (field === 'priority') out.priority = node.name ? node.name.toLowerCase() : null;
   }
   return out;
}

/** A GraphQL query or mutation with Pulldasher's token, for a caller outside
 * this module (bin/sync-issue-fields). */
export function graphql(query, variables) {
   return github.graphql(query, variables);
}

function getIssueFields(repo, number) {
   const [owner, name] = parseRepo(repo);
   return logErrors(
      github
         .graphql(ISSUE_FIELDS_QUERY, { owner, name, number })
         .then(data => fieldsFromNodes(data.repository?.issue?.issueFieldValues?.nodes)),
      'Getting the issue fields of issue %s in repo %s',
      number,
      repo
   );
}

function getIssue(repo, number) {
   const searchParams = params({ issue_number: number }, repo);
   return logErrors(
      githubRest.issues
         .get(searchParams)
         .then(res => res.data)
         .then(addRepo(searchParams)),
      'Getting issue %s in repo %s',
      number,
      repo
   );
}

/**
 * Get array of Label objects from complete list of a Issue's events.
 *
 * Note: ghIssue at this point has always come from one of the
 * get*Issues() commands and thus has been augmented with the
 * issue.repo property.
 */
function getLabelsFromEvents(events, ghIssue) {
   gitDebug(
      'Extracting label assignments from %s issue events for #%s',
      events.length,
      ghIssue.number
   );

   // Narrow list to relevant labeled/unlabeled events.
   events = _.filter(events, function (event) {
      return event.event === 'labeled' || event.event === 'unlabeled';
   });

   gitDebug('Found %s label events for #%s', events.length, ghIssue.number);

   // Build simple Event objects with all the info we care about.
   events = events.map(function (event) {
      return {
         type: event.event,
         name: event.label.name,
         user: getLogin(event.actor),
         created_at: utils.fromDateString(event.created_at),
      };
   });

   // Group label events by label name.
   var labels = _.groupBy(events, 'name');

   // Get a list of the most recent events for each label.
   labels = _.map(labels, function (events) {
      events = _.sortBy(events, 'created_at');
      return _.last(events);
   });

   labels = _.filter(labels, function (event) {
      return event.type === 'labeled';
   });

   gitDebug('Found %s unique labels for #%s', labels.length, ghIssue.number);

   // If these are available, use them as the canonical source, only augmented
   // by the data from events. If a label is renamed, the events will retain
   // the old name but the list of labels on the issue itself will be correct.
   // So, if a label is renamed, we'll lose the labeler and the date.
   if (ghIssue.labels && ghIssue.labels.length) {
      gitDebug('Using %s labels from the github issue', ghIssue.labels.length);
      // Includes labeller and a time from the events api
      var eventLabels = _.indexBy(labels, 'name');

      return ghIssue.labels.map(function (label) {
         var eventLabel = eventLabels[label.name];
         return new Label(
            { name: label.name },
            ghIssue.number,
            ghIssue.repo,
            eventLabel && eventLabel.user,
            eventLabel && eventLabel.created_at
         );
      });
   }

   // Construct Label objects.
   return labels.map(function (label) {
      return new Label(
         { name: label.name },
         ghIssue.number,
         ghIssue.repo,
         label.user,
         label.created_at
      );
   });
}

/**
 * Derive each currently-requested reviewer's `{ login, at, self }` from an
 * issue's raw events stream (the same stream getLabelsFromEvents reads via
 * issues.listEvents) -- no extra API calls. Walks the review_requested /
 * review_request_removed events in order and nets them out to who is
 * *currently* requested, each with when the request landed (epoch seconds)
 * and whether it was a claim.
 *
 * `requestedReviewerLogins` (the pull payload's own requested_reviewers) is
 * authoritative for WHO is currently requested -- the events only supply
 * when/how, and can be incomplete (GitHub caps how far back the events API
 * goes). A login in that list with no matching event still gets an entry,
 * just `{ at: null, self: false }`, per the wire contract.
 *
 * `self` is true when the request was made by the reviewer themself (a
 * GitHub-UI self-request) or by pulldasher's own bot account (a claim, made
 * via requestReviewer with the bot token) -- both read as "this reviewer
 * claimed the review" rather than someone else asking them to look at it.
 * `botLogin` is whatever getBotLogin() resolved to; null (lookup failed, or
 * hasn't resolved yet) just means the bot-request case never matches.
 *
 * A login whose request was made, never removed by the author
 * (review_request_removed means withdrawn), and is no longer open is appended
 * with `answered: true`: GitHub drops a request when the reviewer reviews.
 */
export function deriveReviewRequests(events, requestedReviewerLogins, botLogin) {
   const relevant = _.filter(
      events,
      event => event.event === 'review_requested' || event.event === 'review_request_removed'
   );
   const ordered = _.sortBy(relevant, 'created_at');

   const activeByLogin = new Map();
   ordered.forEach(event => {
      // A team request has no individual to attribute this to; the team's
      // slug rides on the pull's requested_teams instead.
      if (!event.requested_reviewer) {
         return;
      }
      const login = getLogin(event.requested_reviewer);
      if (event.event === 'review_request_removed') {
         activeByLogin.delete(login);
         return;
      }
      const actorLogin = getLogin(event.actor);
      activeByLogin.set(login, {
         login,
         at: Math.floor(utils.toUnixTime(event.created_at)),
         self: actorLogin === login || (Boolean(botLogin) && actorLogin === botLogin),
      });
   });

   const open = new Set(requestedReviewerLogins);
   // GitHub clears a request the moment the reviewer submits any review, so a
   // request that was made, never withdrawn, and is no longer open was
   // answered. Without remembering it, a push would read as a PR nobody asked
   // anyone about.
   const answered = [...activeByLogin.values()]
      .filter(r => !open.has(r.login))
      .map(r => ({ ...r, answered: true }));
   return [
      ...requestedReviewerLogins.map(
         login => activeByLogin.get(login) || { login, at: null, self: false }
      ),
      ...answered,
   ];
}

/**
 * Find when the issue's current assignee was assigned, from its events.
 *
 * The issue object carries the assignee but no assignment time, so we read it
 * from the most recent `assigned` event for that assignee. Returns the event's
 * raw `created_at` timestamp (normalized by `getFromGH`, like `closed_at`), or
 * null when the issue is unassigned or no matching event exists.
 */
function getAssignedDateFromEvents(events, ghIssue) {
   var assignee = ghIssue.assignee && ghIssue.assignee.login;
   if (!assignee) {
      return null;
   }

   var assignments = _.filter(events, function (event) {
      return event.event === 'assigned' && event.assignee && event.assignee.login === assignee;
   });

   var latest = _.last(_.sortBy(assignments, 'created_at'));
   return latest ? latest.created_at : null;
}

/**
 * Return the default api params merged with the overrides
 */
function params(apiParams, fullRepoName) {
   const [owner, repo] = parseRepo(fullRepoName);

   return _.extend(
      {
         owner,
         repo,
      },
      apiParams
   );
}

/**
 * Returns a function that uses the search parameters to add the "repo"
 * property to all the results. When we ask for a list of open issues from the
 * API for a particular repo, those results don't have references to the repo
 * we asked about, so we have to inject them to normalize the structure of the
 * object.
 */
function addRepo({ owner, repo }) {
   function addRepositoryField(ghIssue) {
      ghIssue.repo = owner + '/' + repo;
   }
   return function (results) {
      if (Array.isArray(results)) {
         results.forEach(addRepositoryField);
      } else {
         addRepositoryField(results);
      }
      return results;
   };
}

/**
 * Splits the repo into the owner and repo name.
 */
function parseRepo(repo) {
   return repo.split('/');
}

/**
 * Return a promise for all issue events for the given issue / pull
 */
function getIssueEvents(repo, number) {
   return logErrors(
      github.paginate(
         githubRest.issues.listEvents,
         params({ issue_number: number, per_page: 100 }, repo)
      ),
      'Getting events for issue %s:%s',
      repo,
      number
   );
}

function getIssueComments(repo, number) {
   return logErrors(
      github.paginate(
         githubRest.issues.listComments,
         params({ issue_number: number, per_page: 100 }, repo)
      ),
      'Getting comments for issue %s:%s',
      repo,
      number
   );
}

function getReviews(repo, number) {
   return logErrors(
      github.paginate(
         githubRest.pulls.listReviews,
         params({ pull_number: number, per_page: 100 }, repo)
      ),
      'Getting reviews for pull %s:%s',
      repo,
      number
   );
}

function getPullReviewComments(repo, number) {
   return logErrors(
      github.paginate(
         githubRest.pulls.listReviewComments,
         params({ pull_number: number, per_page: 100 }, repo)
      ),
      'Getting pull review comments for pull %s:%s',
      repo,
      number
   );
}

// repo#number@sha -> commit list, so repeat webhooks on one head don't refetch
const COMMITS_MEMO_MAX = 2000;
const commitsMemo = new Map();
async function getPullCommitsMemo(repo, number, sha) {
   const key = `${repo}#${number}@${sha}`;
   if (commitsMemo.has(key)) return commitsMemo.get(key);
   // keep only what stampSurvivesBaseMerges reads: listCommits objects run to
   // several KB each, and this holds up to 2000 heads x 250 commits
   const commits = (await getPullCommits(repo, number)).map(c => ({
      parents: (c.parents ?? []).map(() => ({})),
      commit: {
         message: String(c.commit?.message ?? '').split('\n')[0],
         committer: { date: c.commit?.committer?.date },
      },
   }));
   commitsMemo.set(key, commits);
   if (commitsMemo.size > COMMITS_MEMO_MAX) commitsMemo.delete(commitsMemo.keys().next().value);
   return commits;
}

// oldest first, with parents and committer dates; GitHub lists at most 250
function getPullCommits(repo, number) {
   return logErrors(
      github.paginate(
         githubRest.pulls.listCommits,
         params({ pull_number: number, per_page: 100 }, repo)
      ),
      'Getting commits for pull %s:%s',
      repo,
      number
   );
}

export function getPullFilePaths(repo, number) {
   return logErrors(
      (async () => {
         const paths = [];
         let page = 1;
         for (; page <= 3; page++) {
            const res = await githubRest.pulls.listFiles(
               params({ pull_number: number, per_page: 100, page }, repo)
            );
            paths.push(...res.data.map(f => f.filename));
            if (res.data.length < 100) break;
         }
         return paths;
      })(),
      'Getting changed files for pull %s:%s',
      repo,
      number
   );
}

function getCommit(repo, sha) {
   return logErrors(
      githubRest.repos.getCommit(params({ ref: sha }, repo)).then(res => res.data),
      'Getting commit for %s:%s',
      repo,
      sha
   );
}

function getCommitStatuses(repo, ref) {
   return logErrors(
      githubRest.repos
         .getCombinedStatusForRef(params({ ref, per_page: 100 }, repo))
         .then(res => res.data.statuses)
         .then(statuses => statuses || []),
      'Getting commit status for %s:%s',
      repo,
      ref
   );
}

// One call lists every check run on the head commit. A fine-grained token
// can't read check runs (1accc56c moved off this call for that), so after the
// first refusal this process lists each workflow run's jobs instead, about 13
// calls per iFixit/ifixit pull.
let checkRunsRefused = false;

export function getCheckRuns(repo, ref) {
   if (checkRunsRefused) {
      return getAllJobRuns(repo, ref);
   }
   return github
      .paginate(githubRest.checks.listForRef, params({ ref, per_page: 100 }, repo))
      .catch(err => {
         if (err.status !== 403 || !/not accessible/i.test(err.message)) {
            throw err;
         }
         checkRunsRefused = true;
         gitDebug('Check runs refused (%s), listing workflow jobs instead', err.message);
         return getAllJobRuns(repo, ref);
      });
}

function getAllJobRuns(repo, ref) {
   return logErrors(
      github
         .paginate(
            githubRest.actions.listWorkflowRunsForRepo,
            params(
               {
                  head_sha: ref,
                  exclude_pull_requests: true,
                  per_page: 100,
               },
               repo
            )
         )
         .then(runs => Promise.all((runs || []).map(getJobRunsFromWorkflow)))
         .then(runs => runs.flat(1)),
      'Getting workflow runs for %s:%s',
      repo,
      ref
   );
}

function getJobRunsFromWorkflow(workflowRun) {
   return logErrors(
      github
         .paginate(
            githubRest.actions.listJobsForWorkflowRun,
            params(
               {
                  run_id: workflowRun.id,
                  per_page: 100,
               },
               workflowRun.repository.full_name
            )
         )
         .then(jobs => jobs || []),
      'Getting jobs runs for %s:%s',
      workflowRun.repository.full_name,
      workflowRun.name
   );
}

/**
 * Remove all entries that have the pull_request key set to something truthy
 */
function filterOutPulls(issues) {
   gitDebug('Filtering out pulls from list of %s issues', issues.length);
   issues = _.filter(issues, issue => !issue.pull_request || !issue.pull_request.url);
   gitDebug('Filtered down to %s issues', issues.length);
   return issues;
}

function logErrors(promise, ...messageAndArgs) {
   gitDebug(...messageAndArgs);
   return promise.catch(err => {
      messageAndArgs[0] = 'Error: Failed while: ' + messageAndArgs[0];
      gitDebug(...messageAndArgs);
      throw err;
   });
}

/**
 * Paginate a bulk listing, pacing between pages so a full-repo list can't burst
 * through the quota. Page one fetches un-paced and seeds the pacer's quota view
 * (the bin's observeRateLimit hook records each response); each `gate()` then
 * spaces the fetch of the next page. The gate fronts a fetch, so it only runs
 * when another page follows — gating after the last page would delay the result
 * (or, below the reserve floor, pause for a full reset window) with no fetch
 * left to pace. The `pacer` is injected by the caller — the CLI backfill bins
 * pass a real one; everything else takes the default no-op, so the pages fetch
 * unpaced (the server's startup open-pulls listing, and the live webhook/socket
 * path, which never lists whole repos anyway).
 */
async function pacedPaginate(route, parameters, pacer = noopPacer) {
   const items = [];
   for await (const response of github.paginate.iterator(route, parameters)) {
      items.push(...response.data);
      if (hasNextPage(response)) {
         await pacer.gate();
      }
   }
   return items;
}

/**
 * Whether a paginated response links to a further page — the same `rel="next"`
 * Link-header signal Octokit's own iterator uses to decide whether to continue.
 */
function hasNextPage(response) {
   const link = response.headers && response.headers.link;
   return Boolean(link) && link.includes('rel="next"');
}

// Octokit's throttling runs GraphQL calls one at a time, a second apart, in
// the lane REST writes (a claim's review request) also wait in, so one query
// reads both lists and a press asks for one repo at a time.
const PULLS_TO_COMPARE_QUERY = `query(
   $owner: String!
   $name: String!
   $withOpen: Boolean!
   $openCursor: String
   $withClosed: Boolean!
   $closedCursor: String
) {
   repository(owner: $owner, name: $name) {
      open: pullRequests(states: OPEN, first: 100, after: $openCursor)
         @include(if: $withOpen) {
         pageInfo { hasNextPage endCursor }
         nodes {
            number
            updatedAt
            isDraft
            headRefOid
            mergeable
            labels(first: 100) { nodes { name } }
            comments { totalCount }
            reviews { totalCount }
            commits(last: 1) { nodes { commit { oid committedDate } } }
         }
      }
      closed: pullRequests(
         states: [CLOSED, MERGED]
         first: 100
         after: $closedCursor
         orderBy: { field: UPDATED_AT, direction: DESC }
      ) @include(if: $withClosed) {
         pageInfo { hasNextPage endCursor }
         nodes { number updatedAt closedAt }
      }
   }
}`;

/**
 * Add a page of a pullRequests connection to `list` while `keep` accepts its
 * nodes, and note whether another page is worth reading.
 */
function takePage(list, page, keep) {
   const kept = page.nodes.filter(keep);
   list.nodes.push(...kept);
   list.more = page.pageInfo.hasNextPage && kept.length === page.nodes.length;
   list.cursor = page.pageInfo.endCursor;
}
