import config from './config-loader.js';
import debug from './debug.js';
import gitManager, {
   addGraphqlPoints,
   assemblePull,
   getBotLogin,
   getCheckRuns,
   getPullFilePaths,
} from './git-manager.js';
import { noopPacer } from './pacer.js';
import { setTimeout as sleepFor } from 'node:timers/promises';

const log = debug('pulldasher:graphql-pulls');

/**
 * Bulk pull refreshes through GitHub's GraphQL API. One query reads a batch of
 * pulls with everything parse() reads from about ten REST calls each: labels
 * and their events, review requests, comments, reviews, review comments, the
 * head commit's statuses and check runs, its changed files and its commits.
 * Each pull comes back as a record, `{ githubPull, fetched }`, shaped like
 * the REST responses, and assemblePull turns it into the same Pull, so a
 * GraphQL refresh writes the same rows as a REST one.
 *
 * A list longer than a page is read to its end with follow-up queries for
 * that pull. A pull GraphQL can't answer for (an error on its part of the
 * query, or a head commit the query didn't reach) comes back in `fallbacks`
 * for the caller to refresh over REST.
 *
 * Two answers differ from REST's by design. Check runs come from the head
 * commit's status-check rollup, which keeps the latest run of each check: a
 * check re-run on the same commit was listed by REST once per run, and the
 * one row the DB keeps per context was whichever was written last. And an
 * open pull's mergeability GraphQL doesn't know yet is asked again
 * (settleMergeable) rather than read as unknown.
 *
 * Single-pull refreshes (webhooks, the socket) stay on REST.
 */

// 25 pulls cost about 20 points of the 5,000 an hour, follow-ups included
// (50 cost twice that). Points scale with the pulls, so a bigger batch saves
// nothing, and it nears GitHub's per-query resource limit on long check lists.
export const BATCH_SIZE = config.github.graphqlBatchSize ?? 25;

const PAGE = 'pageInfo { hasNextPage endCursor }';
// REST names a GitHub App's account `name[bot]`; GraphQL's Bot.login is `name`.
const ACTOR = '__typename login ... on User { databaseId } ... on Bot { databaseId }';
const REVIEWER = `__typename
   ... on User { login databaseId }
   ... on Bot { login databaseId }
   ... on Mannequin { login }
   ... on Team { slug }`;
const COMMENT = `fullDatabaseId body createdAt author { ${ACTOR} }`;
const REVIEW = `fullDatabaseId body state submittedAt author { ${ACTOR} }`;
const REVIEW_COMMENT = `fullDatabaseId createdAt author { ${ACTOR} }`;
const THREAD = `id comments(first: 30) { ${PAGE} nodes { ${REVIEW_COMMENT} } }`;
const EVENT_TYPES =
   'itemTypes: [LABELED_EVENT, UNLABELED_EVENT, REVIEW_REQUESTED_EVENT, REVIEW_REQUEST_REMOVED_EVENT]';
const EVENT = `__typename
   ... on LabeledEvent { createdAt actor { ${ACTOR} } label { name } }
   ... on UnlabeledEvent { createdAt actor { ${ACTOR} } label { name } }
   ... on ReviewRequestedEvent { createdAt actor { ${ACTOR} } requestedReviewer { ${REVIEWER} } }
   ... on ReviewRequestRemovedEvent { createdAt actor { ${ACTOR} } requestedReviewer { ${REVIEWER} } }`;
const COMMIT = 'oid committedDate message parents { totalCount }';
const CHECK_RUN = `name status conclusion url detailsUrl startedAt completedAt
   checkSuite { app { slug } }`;
// The rollup holds the latest run of each check and the latest status of each
// context; the statuses come from `status`, which a token that can't read
// checks still reads.
const CHECKS = `contexts(first: 100) { ${PAGE} nodes { __typename ... on CheckRun { ${CHECK_RUN} } } }`;
const HEAD_COMMIT = `id oid committedDate
   status { contexts { context state description targetUrl createdAt } }
   statusCheckRollup @include(if: $withChecks) { ${CHECKS} }`;

const PULL = `
   number state title body isDraft createdAt updatedAt closedAt mergedAt mergeable
   additions deletions changedFiles
   baseRefName headRefName headRefOid
   baseRepository { nameWithOwner }
   headRepository { name owner { login } }
   milestone { title dueOn }
   author { ${ACTOR} }
   assignees(first: 25) { ${PAGE} nodes { login databaseId } }
   reviewRequests(first: 25) { ${PAGE} nodes { requestedReviewer { ${REVIEWER} } } }
   labels(first: 100) { ${PAGE} nodes { name } }
   comments(first: 100) { ${PAGE} nodes { ${COMMENT} } }
   reviews(first: 100) { ${PAGE} nodes { ${REVIEW} } }
   reviewThreads(first: 50) { ${PAGE} nodes { ${THREAD} } }
   timelineItems(first: 100, ${EVENT_TYPES}) { ${PAGE} nodes { ${EVENT} } }
   files(first: 100) { totalCount nodes { path } }
   commits(last: 100) { totalCount nodes { commit { ${COMMIT} } } }
   headCommit: commits(last: 1) { nodes { commit { ${HEAD_COMMIT} } } }`;

const RATE_LIMIT = 'rateLimit { cost remaining resetAt used }';

// Every document starts with `query`: a dev copy's read-only guard
// (github.readOnly) lets only those through.
export const LIST_QUERY = `query(
   $owner: String!
   $name: String!
   $states: [PullRequestState!]
   $first: Int!
   $after: String
   $withChecks: Boolean!
) {
   ${RATE_LIMIT}
   repository(owner: $owner, name: $name) {
      pullRequests(states: $states, first: $first, after: $after, orderBy: { field: CREATED_AT, direction: ASC }) {
         ${PAGE}
         nodes { ${PULL} }
      }
   }
}`;

// Every pull's number and updatedAt, newest change first: about a point per
// 100 pulls.
export const UPDATED_QUERY = `query($owner: String!, $name: String!, $after: String) {
   ${RATE_LIMIT}
   repository(owner: $owner, name: $name) {
      pullRequests(first: 100, after: $after, orderBy: { field: UPDATED_AT, direction: DESC }) {
         ${PAGE}
         nodes { number updatedAt }
      }
   }
}`;

export function byNumberQuery(numbers) {
   const pulls = numbers.map((n, i) => `p${i}: pullRequest(number: ${n}) { ${PULL} }`).join('\n');
   return `query($owner: String!, $name: String!, $withChecks: Boolean!) {
   ${RATE_LIMIT}
   repository(owner: $owner, name: $name) {
      ${pulls}
   }
}`;
}

// The rest of one pull's list, a page at a time.
const MORE_ON_PULL = {
   assignees: `assignees(first: 100, after: $after) { ${PAGE} nodes { login databaseId } }`,
   reviewRequests: `reviewRequests(first: 100, after: $after) { ${PAGE} nodes { requestedReviewer { ${REVIEWER} } } }`,
   labels: `labels(first: 100, after: $after) { ${PAGE} nodes { name } }`,
   comments: `comments(first: 100, after: $after) { ${PAGE} nodes { ${COMMENT} } }`,
   reviews: `reviews(first: 100, after: $after) { ${PAGE} nodes { ${REVIEW} } }`,
   reviewThreads: `reviewThreads(first: 50, after: $after) { ${PAGE} nodes { ${THREAD} } }`,
   timelineItems: `timelineItems(first: 100, after: $after, ${EVENT_TYPES}) { ${PAGE} nodes { ${EVENT} } }`,
   files: `files(first: 100, after: $after) { ${PAGE} nodes { path } }`,
   commits: `commits(first: 100, after: $after) { ${PAGE} nodes { commit { ${COMMIT} } } }`,
};

const morePullQuery =
   field => `query($owner: String!, $name: String!, $number: Int!, $after: String) {
   ${RATE_LIMIT}
   repository(owner: $owner, name: $name) {
      pullRequest(number: $number) { ${MORE_ON_PULL[field]} }
   }
}`;

// The rest of a list below the pull (a thread's comments, the head commit's
// checks), by the id of the node that holds it.
const MORE_ON_NODE = {
   threadComments: `... on PullRequestReviewThread { comments(first: 100, after: $after) { ${PAGE} nodes { ${REVIEW_COMMENT} } } }`,
   checks: `... on Commit { statusCheckRollup { contexts(first: 100, after: $after) { ${PAGE} nodes { __typename ... on CheckRun { ${CHECK_RUN} } } } } }`,
};

const moreNodeQuery = kind => `query($id: ID!, $after: String) {
   ${RATE_LIMIT}
   node(id: $id) { ${MORE_ON_NODE[kind]} }
}`;

// REST's pulls.listCommits stops at 250 and pulls.listFiles is read for 300
// (git-manager), so the follow-ups stop there too.
const COMMITS_CAP = 250;
const FILES_CAP = 300;

// A fine-grained token can't read check runs; after the first refusal this
// process asks without them and lists them over REST (git-manager's
// getCheckRuns, which then lists workflow jobs).
let checksRefused = false;

/**
 * Run a query, add its points to the process's tally and hand its rateLimit
 * to `pacer`. GitHub answers a query that partly failed with the data it has
 * and an error per failed part: that answer resolves as `{ data, errors }`;
 * anything else rejects.
 */
async function ask(query, variables, pacer) {
   let data;
   let errors = [];
   try {
      data = await gitManager.graphql(query, variables);
   } catch (err) {
      if (!err || !err.data || !Array.isArray(err.errors)) {
         throw err;
      }
      data = err.data;
      errors = err.errors;
   }
   if (data && data.rateLimit) {
      addGraphqlPoints(data.rateLimit.cost);
      pacer.observeGraphql(data.rateLimit);
   }
   return { data, errors };
}

// A refused check-runs read: every error is FORBIDDEN, under the rollup.
function checksWereRefused(errors) {
   return (
      errors.length > 0 &&
      errors.every(
         e => e.type === 'FORBIDDEN' && (e.path || []).some(part => part === 'statusCheckRollup')
      )
   );
}

/**
 * Ask a batch query, again without the check runs if the token can't read
 * them. Resolves to `{ data, errors }`; each error's path says which pull
 * GraphQL couldn't answer for (failedIndexes). Rejects when no data came back.
 */
async function askBatch(query, variables, pacer) {
   let answer = await ask(query, { ...variables, withChecks: !checksRefused }, pacer);
   if (!checksRefused && checksWereRefused(answer.errors)) {
      log('check runs refused over GraphQL; reading them over REST from now on');
      checksRefused = true;
      answer = await ask(query, { ...variables, withChecks: false }, pacer);
   }
   if (!answer.data) {
      throw new Error(answer.errors.map(e => e.message).join('; ') || 'empty GraphQL answer');
   }
   return { data: answer.data, errors: answer.errors };
}

/**
 * Every open pull in `repo` (or every pull with `states` given), a batch at a
 * time. `onPage({ records, fallbacks })` is awaited after each batch, so a
 * caller can save one batch before the next is read. Each batch waits for
 * `pacer`. Rejects when a batch can't be read at all; the batches before it
 * were already handed over.
 */
export async function listPulls(
   repo,
   { states = ['OPEN'], pacer = noopPacer, onPage, first = BATCH_SIZE, sleep = sleepFor } = {}
) {
   const [owner, name] = repo.split('/');
   let after = null;
   for (;;) {
      await sleep(pacer.claim());
      const { data, errors } = await askBatch(
         LIST_QUERY,
         { owner, name, states, first, after },
         pacer
      );
      const connection = data.repository.pullRequests;
      const failed = failedIndexes(errors, ['repository', 'pullRequests', 'nodes']);
      const page = await toPage(
         owner,
         name,
         connection.nodes.map((node, i) => (failed.has(String(i)) ? null : node)),
         connection.nodes.map(node => node && node.number),
         pacer
      );
      log('%s: read %s pulls (%s over REST)', repo, page.records.length, page.fallbacks.length);
      await onPage(page);
      if (!connection.pageInfo.hasNextPage) {
         return;
      }
      after = connection.pageInfo.endCursor;
   }
}

/**
 * The pulls `numbers` in `repo`, in batches, each waiting for `pacer`.
 * Resolves to `{ records, fallbacks }`. A number that isn't a pull, or whose
 * batch can't be read at all, is a fallback.
 */
export async function getPulls(
   repo,
   numbers,
   { pacer = noopPacer, first = BATCH_SIZE, sleep = sleepFor } = {}
) {
   const [owner, name] = repo.split('/');
   const result = { records: [], fallbacks: [] };
   for (let i = 0; i < numbers.length; i += first) {
      const batch = numbers.slice(i, i + first).map(Number);
      await sleep(pacer.claim());
      let answer;
      try {
         answer = await askBatch(byNumberQuery(batch), { owner, name }, pacer);
      } catch (err) {
         console.error(
            'GraphQL refresh of %s pulls in %s failed, falling back to REST: %s',
            batch.length,
            repo,
            (err && err.message) || err
         );
         result.fallbacks.push(...batch.map(number => ({ repo, number })));
         continue;
      }
      const failed = failedIndexes(answer.errors, ['repository']);
      // a null repository (not found, no access) leaves every number to REST
      const repository = (answer.data && answer.data.repository) || {};
      const page = await toPage(
         owner,
         name,
         batch.map((_, j) => (failed.has('p' + j) ? null : repository['p' + j])),
         batch,
         pacer
      );
      result.records.push(...page.records);
      result.fallbacks.push(...page.fallbacks);
   }
   return result;
}

/**
 * The numbers of the pulls in `repo`, in any state, that GitHub says changed
 * at or after `since` (unix seconds), newest change first; each page waits
 * for `pacer`. GitHub's updatedAt moves with every comment and review, which
 * the DB's date_updated doesn't. Rejects when a page can't be read whole; the
 * error has `unreachable` set when GitHub can't find the repo or refuses it.
 */
export async function listUpdatedSince(repo, since, { pacer = noopPacer, sleep = sleepFor } = {}) {
   const [owner, name] = repo.split('/');
   const numbers = [];
   let after = null;
   for (;;) {
      await sleep(pacer.claim());
      const { data, errors } = await ask(UPDATED_QUERY, { owner, name, after }, pacer);
      const repository = data && data.repository;
      if (!repository || errors.length) {
         const err = new Error(
            errors.map(e => e.message).join('; ') || `GitHub has no repository ${repo}`
         );
         err.unreachable =
            !repository &&
            (errors.length === 0 ||
               errors.some(e => e.type === 'NOT_FOUND' || e.type === 'FORBIDDEN'));
         throw err;
      }
      const connection = repository.pullRequests;
      for (const node of connection.nodes) {
         if (Date.parse(node.updatedAt) / 1000 < since) {
            return numbers;
         }
         numbers.push(node.number);
      }
      if (!connection.pageInfo.hasNextPage) {
         return numbers;
      }
      after = connection.pageInfo.endCursor;
   }
}

// The pull positions errors point at: the path element after `prefix`.
function failedIndexes(errors, prefix) {
   const failed = new Set();
   for (const error of errors) {
      const path = error.path || [];
      if (prefix.every((part, i) => path[i] === part) && path.length > prefix.length) {
         failed.add(String(path[prefix.length]));
      }
   }
   return failed;
}

// Records for the nodes that came back whole, fallbacks for the rest.
async function toPage(owner, name, nodes, numbers, pacer) {
   const repo = owner + '/' + name;
   // `dropped` counts the nodes GraphQL answered null for with no number to
   // fall back on, so a caller can report them
   const page = { records: [], fallbacks: [], dropped: 0 };
   for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      const number = node ? node.number : numbers[i];
      try {
         const record = node && (await toRecord(owner, name, node, pacer));
         if (record) {
            page.records.push(record);
            continue;
         }
      } catch (err) {
         console.error(
            'GraphQL refresh of pull %s in %s failed, falling back to REST: %s',
            number,
            repo,
            (err && err.message) || err
         );
      }
      if (number != null) {
         page.fallbacks.push({ repo, number });
      } else {
         page.dropped++;
      }
   }
   await settleMergeable(owner, name, page.records, pacer);
   return page;
}

/**
 * GraphQL answers UNKNOWN for the mergeability of most pulls nobody has
 * looked at lately, where REST's pulls.get waits for GitHub to work it out,
 * and writing that as null would hide a conflict. The first read starts the
 * check, so ask the open pulls still UNKNOWN again in one query (about a
 * point), and pulls.get the few still unknown after that.
 */
async function settleMergeable(owner, name, records, pacer) {
   const unknown = records.filter(
      r => r.githubPull.state === 'open' && r.githubPull.mergeable == null
   );
   if (!unknown.length) {
      return;
   }
   const pulls = unknown
      .map((r, i) => `p${i}: pullRequest(number: ${Number(r.githubPull.number)}) { mergeable }`)
      .join('\n');
   try {
      const { data } = await ask(
         `query($owner: String!, $name: String!) {
   ${RATE_LIMIT}
   repository(owner: $owner, name: $name) { ${pulls} }
}`,
         { owner, name },
         pacer
      );
      unknown.forEach((record, i) => {
         const answer = data.repository && data.repository['p' + i];
         record.githubPull.mergeable = MERGEABLE[answer && answer.mergeable] ?? null;
      });
   } catch (err) {
      log('asking mergeability again failed: %s', (err && err.message) || err);
   }
   for (const record of unknown.filter(r => r.githubPull.mergeable == null)) {
      try {
         const full = await gitManager.getPull(owner + '/' + name, record.githubPull.number);
         record.githubPull.mergeable = full.mergeable;
      } catch (err) {
         log('pulls.get for mergeability failed: %s', (err && err.message) || err);
      }
   }
}

/**
 * Read the rest of every list on `node` that ran past its first page, then
 * shape it as a record. Null when the query didn't reach the pull's head
 * commit, which REST then reads.
 */
export async function toRecord(owner, name, node, pacer = noopPacer) {
   const head = node.headCommit.nodes[0] && node.headCommit.nodes[0].commit;
   if (!head || head.oid !== node.headRefOid) {
      return null;
   }
   const more = (field, connection) =>
      readRest(connection, after =>
         ask(morePullQuery(field), { owner, name, number: node.number, after }, pacer).then(
            ({ data }) => data.repository.pullRequest[field]
         )
      );
   const moreOnNode = (kind, field, id, connection) =>
      readRest(connection, after =>
         ask(moreNodeQuery(kind), { id, after }, pacer).then(({ data }) => data.node[field])
      );

   for (const field of [
      'assignees',
      'reviewRequests',
      'labels',
      'comments',
      'reviews',
      'reviewThreads',
      'timelineItems',
   ]) {
      await more(field, node[field]);
   }
   for (const thread of node.reviewThreads.nodes) {
      await moreOnNode('threadComments', 'comments', thread.id, thread.comments);
   }
   let jobRuns;
   if (head.statusCheckRollup !== undefined) {
      const contexts = head.statusCheckRollup && head.statusCheckRollup.contexts;
      if (contexts) {
         await readRest(contexts, after =>
            ask(moreNodeQuery('checks'), { id: head.id, after }, pacer).then(
               ({ data }) => data.node.statusCheckRollup.contexts
            )
         );
      }
      jobRuns = ((contexts && contexts.nodes) || [])
         .filter(context => context.__typename === 'CheckRun')
         .map(toCheckRun);
   } else {
      jobRuns = await getCheckRuns(owner + '/' + name, node.headRefOid);
   }
   return shapeRecord(node, head, jobRuns, {
      loadCommits: async () => {
         const commits = node.commits;
         if (commits.totalCount <= commits.nodes.length) {
            return commits.nodes.map(toCommit);
         }
         const all = { nodes: [], pageInfo: { hasNextPage: true, endCursor: null } };
         await readRest(
            all,
            after =>
               ask(
                  morePullQuery('commits'),
                  { owner, name, number: node.number, after },
                  pacer
               ).then(({ data }) => data.repository.pullRequest.commits),
            COMMITS_CAP
         );
         return all.nodes.slice(0, COMMITS_CAP).map(toCommit);
      },
      loadFilePaths: async () => {
         const files = node.files;
         if (!files) {
            // GitHub leaves out the files of a very large diff; REST lists them
            return getPullFilePaths(owner + '/' + name, node.number);
         }
         if (files.totalCount <= files.nodes.length) {
            return files.nodes.map(file => file.path);
         }
         const all = { nodes: [], pageInfo: { hasNextPage: true, endCursor: null } };
         await readRest(
            all,
            after =>
               ask(morePullQuery('files'), { owner, name, number: node.number, after }, pacer).then(
                  ({ data }) => data.repository.pullRequest.files
               ),
            FILES_CAP
         );
         return all.nodes.slice(0, FILES_CAP).map(file => file.path);
      },
   });
}

/**
 * Append the pages after `connection`'s first to its nodes, in place, until
 * none are left or `cap` nodes are in. `fetchPage(after)` resolves to the
 * next page.
 */
async function readRest(connection, fetchPage, cap = Infinity) {
   while (connection.pageInfo.hasNextPage && connection.nodes.length < cap) {
      const page = await fetchPage(connection.pageInfo.endCursor);
      connection.nodes.push(...page.nodes);
      connection.pageInfo = page.pageInfo;
   }
}

/**
 * The REST shapes git-manager's parse reads, from one GraphQL pull. Exported
 * for the tests.
 */
export function shapeRecord(node, head, jobRuns, { loadCommits, loadFilePaths }) {
   const repo = node.baseRepository.nameWithOwner;
   const githubPull = {
      number: node.number,
      state: node.state === 'OPEN' ? 'open' : 'closed',
      title: node.title,
      body: node.body || '',
      draft: node.isDraft,
      created_at: node.createdAt,
      updated_at: node.updatedAt,
      closed_at: node.closedAt,
      merged_at: node.mergedAt,
      mergeable: MERGEABLE[node.mergeable] ?? null,
      milestone: node.milestone && { title: node.milestone.title, due_on: node.milestone.dueOn },
      head: {
         ref: node.headRefName,
         sha: node.headRefOid,
         repo: node.headRepository && {
            name: node.headRepository.name,
            owner: { login: node.headRepository.owner.login },
         },
      },
      base: { ref: node.baseRefName, repo: { full_name: repo } },
      user: toUser(node.author),
      assignees: node.assignees.nodes.map(toUser),
      requested_reviewers: node.reviewRequests.nodes
         .map(request => request.requestedReviewer)
         .filter(reviewer => reviewer && reviewer.__typename !== 'Team')
         .map(toUser),
      requested_teams: node.reviewRequests.nodes
         .map(request => request.requestedReviewer)
         .filter(reviewer => reviewer && reviewer.__typename === 'Team')
         .map(team => ({ slug: team.slug })),
      labels: node.labels.nodes.map(label => ({ name: label.name })),
      additions: node.additions,
      deletions: node.deletions,
      changed_files: node.changedFiles,
   };
   const fetched = {
      comments: node.comments.nodes.map(comment => ({
         id: toId(comment.fullDatabaseId),
         body: comment.body,
         user: toUser(comment.author),
         created_at: comment.createdAt,
      })),
      // REST lists them oldest first, not by thread
      reviewComments: node.reviewThreads.nodes
         .flatMap(thread => thread.comments.nodes)
         .map(comment => ({
            id: toId(comment.fullDatabaseId),
            user: toUser(comment.author),
            created_at: comment.createdAt,
         }))
         .sort((a, b) => a.id - b.id),
      reviews: node.reviews.nodes.map(review => ({
         id: toId(review.fullDatabaseId),
         body: review.body,
         state: review.state,
         user: toUser(review.author),
         submitted_at: review.submittedAt,
      })),
      events: node.timelineItems.nodes.map(toEvent).filter(Boolean),
      headCommit: { commit: { committer: { date: head.committedDate } } },
      commitStatuses: ((head.status && head.status.contexts) || []).map(context => ({
         state: toStatusState(context.state),
         description: context.description,
         target_url: context.targetUrl,
         context: context.context,
         // a status never changes once posted, so REST's updated_at is this too
         created_at: context.createdAt,
         updated_at: context.createdAt,
      })),
      jobRuns,
      botLogin: getBotLogin(),
      // carries the diff stats and mergeable already
      fullPull: githubPull,
      loadCommits,
      loadFilePaths,
   };
   return { githubPull, fetched };
}

// commit_statuses.state is an enum of pending, success, error, failure; a
// status still EXPECTED has not reported yet.
function toStatusState(state) {
   state = state.toLowerCase();
   return state === 'expected' ? 'pending' : state;
}

/** A record's Pull, as git-manager's parse would build it over REST. */
export async function parse(record) {
   const fetched = { ...record.fetched, botLogin: await record.fetched.botLogin };
   return assemblePull(record.githubPull, fetched);
}

const MERGEABLE = { MERGEABLE: true, CONFLICTING: false };

function toId(fullDatabaseId) {
   return fullDatabaseId == null ? null : Number(fullDatabaseId);
}

function toUser(actor) {
   if (!actor || !actor.login) {
      return null;
   }
   return {
      login: actor.__typename === 'Bot' ? actor.login + '[bot]' : actor.login,
      id: actor.databaseId,
   };
}

const EVENT_NAMES = {
   LabeledEvent: 'labeled',
   UnlabeledEvent: 'unlabeled',
   ReviewRequestedEvent: 'review_requested',
   ReviewRequestRemovedEvent: 'review_request_removed',
};

function toEvent(item) {
   const event = EVENT_NAMES[item.__typename];
   if (!event) {
      return null;
   }
   const shaped = { event, actor: toUser(item.actor), created_at: item.createdAt };
   if (item.label !== undefined) {
      // a deleted label leaves its events without one
      if (!item.label) {
         return null;
      }
      shaped.label = { name: item.label.name };
   } else {
      const reviewer = item.requestedReviewer;
      // REST names a team request's team apart and leaves requested_reviewer out
      shaped.requested_reviewer =
         reviewer && reviewer.__typename !== 'Team' ? toUser(reviewer) : null;
   }
   return shaped;
}

// REST's html_url for an Actions job is the job's page, GraphQL's detailsUrl;
// for any other app it is the check run's own page, GraphQL's url.
function toCheckRun(run) {
   const app = run.checkSuite && run.checkSuite.app;
   return {
      name: run.name,
      status: run.status.toLowerCase(),
      conclusion: run.conclusion ? run.conclusion.toLowerCase() : null,
      html_url: app && app.slug === 'github-actions' ? run.detailsUrl : run.url,
      started_at: run.startedAt,
      completed_at: run.completedAt,
   };
}

function toCommit({ commit }) {
   return {
      parents: Array.from({ length: commit.parents.totalCount }, () => ({})),
      commit: {
         message: String(commit.message || '').split('\n')[0],
         committer: { date: commit.committedDate },
      },
   };
}

export default { listPulls, listUpdatedSince, getPulls, parse, toRecord, shapeRecord, BATCH_SIZE };
