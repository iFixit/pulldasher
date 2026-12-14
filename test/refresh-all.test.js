import { test } from "node:test";
import assert from "node:assert/strict";
import gitManager from "../lib/git-manager.js";
import dbManager from "../lib/db-manager.js";
import graphqlPulls from "../lib/graphql-pulls.js";
import Pull from "../models/pull.js";
import {
  batches,
  coveredRepos,
  createRefreshAll,
  pullsToRefresh,
} from "../lib/refresh-all.js";

/**
 * Stand in for GraphQL reads by number: `read(repo, number)` is true for a
 * pull GraphQL answers for, false for one it leaves to REST. Records each
 * batch read and parses a record to its pull.
 */
function fakeGraphql(t, read = () => true) {
  const batchesRead = [];
  t.mock.method(graphqlPulls, "getPulls", async (repo, numbers) => {
    batchesRead.push(`${repo} ${numbers.join(",")}`);
    const page = { records: [], fallbacks: [] };
    for (const number of numbers) {
      if (read(repo, number)) {
        page.records.push({
          githubPull: { number, base: { repo: { full_name: repo } } },
        });
      } else {
        page.fallbacks.push({ repo, number });
      }
    }
    return page;
  });
  t.mock.method(graphqlPulls, "parse", (record) =>
    Promise.resolve(record.githubPull)
  );
  return batchesRead;
}

const CLOSED_SINCE = new Date("2026-09-18T00:00:00Z");
const HEAD_COMMITTED = "2026-09-20T10:00:00Z";

// A pull as the board holds it (pull-manager keeps Pull objects loaded from
// the DB), in step with listed() below unless a test changes one side.
function shown({
  repo = "test/repo-a",
  number = 1,
  state = "open",
  sha = "head1",
  draft = false,
  mergeable = true,
  updatedAt = "2026-09-20T12:00:00Z",
  labels = ["size: S"],
  comments = ["2026-09-20T11:00:00Z"],
  reviews = [],
  signatures = [],
  statuses = ["success"],
} = {}) {
  const user = { login: "someone" };
  return new Pull(
    {
      repo,
      number,
      state,
      draft,
      mergeable,
      updated_at: new Date(updatedAt),
      head: { sha },
      user: { login: "author" },
      cr_req: 1,
      qa_req: 1,
    },
    signatures.map((sig) => ({
      data: { user, active: 1, ...sig, created_at: new Date(sig.at) },
    })),
    comments.map((at, i) => ({
      data: {
        comment_type: "issue",
        comment_id: i,
        created_at: new Date(at),
        user,
      },
    })),
    reviews.map((review) => ({
      data: { ...review, submitted_at: new Date(review.at), user },
    })),
    statuses.map((state) => ({ data: { state } })),
    labels.map((title) => ({ data: { title } }))
  );
}

// The same pull as getPullsToCompare lists it.
function listed({
  repo = "test/repo-a",
  number = 1,
  sha = "head1",
  draft = false,
  mergeable = "MERGEABLE",
  updatedAt = "2026-09-20T12:00:00Z",
  labels = ["size: S"],
  comments = 1,
  reviews = 0,
} = {}) {
  return {
    repo,
    number,
    state: "open",
    updatedAt,
    draft,
    mergeable,
    headSha: sha,
    headCommittedAt: HEAD_COMMITTED,
    labels,
    comments,
    reviews,
  };
}

const closedListing = (number, closedAt, repo = "test/repo-a") => ({
  repo,
  number,
  state: "closed",
  updatedAt: closedAt,
  closedAt,
});

function due(board, listing, listedRepos = ["test/repo-a"]) {
  return pullsToRefresh(board, listing, listedRepos, CLOSED_SINCE).map(
    (pull) => `${pull.repo}#${pull.number} ${pull.why}`
  );
}

test("a pull that matches GitHub isn't refreshed", () => {
  assert.deepEqual(due([shown()], [listed()]), []);
});

test("a pull open on GitHub but missing from the board is refreshed", () => {
  assert.deepEqual(due([], [listed({ number: 7 })]), ["test/repo-a#7 missing"]);
});

test("a pull the board holds closed that GitHub lists open is refreshed", () => {
  assert.deepEqual(due([shown({ state: "closed" })], [listed()]), [
    "test/repo-a#1 missing",
  ]);
});

test("a pull the board holds open that GitHub doesn't list open is refreshed", () => {
  const board = [
    shown({ number: 2 }),
    shown({ repo: "test/repo-b", number: 3 }),
  ];

  // repo-b's listing failed, which proves nothing about its pulls
  assert.deepEqual(due(board, []), ["test/repo-a#2 closed"]);
});

test("a pull closed since the cutoff and missing from the board is refreshed", () => {
  const listing = [
    closedListing(8, "2026-09-27T10:00:00Z"),
    // closed before the board's cutoff: the board wouldn't show it
    closedListing(9, "2026-09-01T10:00:00Z"),
  ];

  assert.deepEqual(due([], listing), ["test/repo-a#8 missing"]);
  // already on the board: nothing to add
  assert.deepEqual(
    due([shown({ number: 8, state: "closed" })], listing.slice(0, 1)),
    []
  );
});

test("a pull pushed to since the board read it is refreshed", () => {
  assert.deepEqual(due([shown()], [listed({ sha: "head2" })]), [
    "test/repo-a#1 head",
  ]);
});

test("a pull marked ready for review since the board read it is refreshed", () => {
  assert.deepEqual(due([shown({ draft: true })], [listed()]), [
    "test/repo-a#1 draft",
  ]);
});

// Master moving can make a pull conflict without any webhook or new updated_at.
test("a pull whose conflict state changed since the board read it is refreshed", () => {
  assert.deepEqual(due([shown()], [listed({ mergeable: "CONFLICTING" })]), [
    "test/repo-a#1 conflict",
  ]);
  assert.deepEqual(due([shown({ mergeable: false })], [listed()]), [
    "test/repo-a#1 conflict",
  ]);
  // already shown conflicting, or GitHub hasn't worked it out yet
  assert.deepEqual(
    due([shown({ mergeable: false })], [listed({ mergeable: "CONFLICTING" })]),
    []
  );
  assert.deepEqual(due([shown()], [listed({ mergeable: "UNKNOWN" })]), []);
});

test("a pull labeled since the board read it is refreshed", () => {
  assert.deepEqual(
    due([shown()], [listed({ labels: ["size: S", "project:x"] })]),
    ["test/repo-a#1 labels"]
  );
});

test("a pull with a comment the board missed is refreshed, even after newer ones arrived", () => {
  const board = [
    shown({ comments: ["2026-09-20T11:00:00Z", "2026-09-21T09:00:00Z"] }),
  ];

  assert.deepEqual(
    due(board, [listed({ comments: 3, updatedAt: "2026-09-21T09:00:00Z" })]),
    ["test/repo-a#1 comments"]
  );
  // the DB keeps deleted comments, so more on the board than on GitHub is fine
  assert.deepEqual(
    due(board, [listed({ comments: 1, updatedAt: "2026-09-21T09:00:00Z" })]),
    []
  );
});

test("a pull with a review the board missed is refreshed", () => {
  assert.deepEqual(due([shown()], [listed({ reviews: 1 })]), [
    "test/repo-a#1 reviews",
  ]);
});

test("a pull GitHub updated after everything the board knows is refreshed", () => {
  assert.deepEqual(
    due([shown()], [listed({ updatedAt: "2026-09-21T00:00:00Z" })]),
    ["test/repo-a#1 updated"]
  );
});

// Comment and review webhooks never touch the pull's row, but GitHub's
// updated_at moves with them: the newest comment counts as known.
test("a pull whose newest activity is a comment the board has isn't refreshed", () => {
  const board = [shown({ comments: ["2026-09-22T08:00:00Z"] })];

  assert.deepEqual(
    due(board, [listed({ updatedAt: "2026-09-22T08:00:00Z" })]),
    []
  );
});

test("a stamp the board shows standing though it predates the head commit is refreshed", () => {
  const stamp = { type: "CR", comment_id: 50, at: "2026-09-20T09:00:00Z" };

  assert.deepEqual(due([shown({ signatures: [stamp] })], [listed()]), [
    "test/repo-a#1 stamp",
  ]);
  // an approval GitHub kept across the push stays standing, as parse() keeps it
  const reviews = [
    { review_id: 50, state: "APPROVED", at: "2026-09-20T09:00:00Z" },
  ];
  assert.deepEqual(
    due([shown({ signatures: [stamp], reviews })], [listed({ reviews: 1 })]),
    []
  );
});

test("a pull whose checks the board still shows running is refreshed", () => {
  assert.deepEqual(
    due([shown({ statuses: ["success", "pending"] })], [listed()]),
    ["test/repo-a#1 ci"]
  );
});

test("coveredRepos adds every repo the board shows to the configured ones", () => {
  const board = [
    shown({ repo: "iFixit/ops" }),
    shown({ repo: "ifixit/ifixit" }),
  ];

  assert.deepEqual(coveredRepos([{ name: "iFixit/ifixit" }], board), [
    "iFixit/ifixit",
    "iFixit/ops",
  ]);
});

// A press lists the board's repos, refetches only what differs, a GraphQL
// batch per pacer slot (REST for a pull GraphQL can't answer for), and tells
// every board how far it got.
test("a press refreshes only the pulls that differ and reports its progress", async (t) => {
  const board = [
    shown({ number: 1 }),
    shown({ repo: "iFixit/ops", number: 2 }),
  ];
  const listedRepos = [];
  t.mock.method(gitManager, "getPullsToCompare", (repo) => {
    listedRepos.push(repo);
    return Promise.resolve(
      repo === "test/repo-a"
        ? [listed({ number: 1 }), listed({ number: 5 })]
        : []
    );
  });
  const batchesRead = fakeGraphql(t, (repo) => repo === "test/repo-a");
  const fetched = [];
  t.mock.method(gitManager, "getPull", (repo, number) => {
    fetched.push(`${repo}#${number}`);
    return Promise.reject(new Error("transient 502"));
  });
  t.mock.method(dbManager, "updateAllPullData", () => Promise.resolve());
  t.mock.method(console, "error", () => {});
  let gates = 0;
  const progress = [];
  const press = createRefreshAll({
    board: () => board,
    repos: [{ name: "test/repo-a" }],
    closedSince: () => CLOSED_SINCE,
    pacer: { restart: () => {}, claim: () => (gates++, 0) },
    onProgress: (p) =>
      progress.push(`${p.state} ${p.done}/${p.total} failed ${p.failed}`),
  });

  await press.start();

  assert.deepEqual(listedRepos, ["test/repo-a", "iFixit/ops"]);
  assert.deepEqual(batchesRead, ["test/repo-a 5", "iFixit/ops 2"]);
  assert.deepEqual(fetched, ["iFixit/ops#2"]);
  assert.equal(gates, 2);
  assert.deepEqual(progress, [
    "checking 0/0 failed 0",
    "refreshing 0/2 failed 0",
    "refreshing 1/2 failed 0",
    "refreshing 2/2 failed 1",
    "done 2/2 failed 1",
  ]);
});

test("a press reads the pulls of a repo in batches of batchSize", async (t) => {
  t.mock.method(gitManager, "getPullsToCompare", () =>
    Promise.resolve([5, 6, 7].map((number) => listed({ number })))
  );
  const batchesRead = fakeGraphql(t);
  t.mock.method(dbManager, "updateAllPullData", () => Promise.resolve());
  const press = createRefreshAll({
    board: () => [],
    repos: [{ name: "test/repo-a" }],
    closedSince: () => CLOSED_SINCE,
    batchSize: 2,
  });

  await press.start();

  assert.deepEqual(batchesRead, ["test/repo-a 5,6", "test/repo-a 7"]);
  assert.equal(press.progress().done, 3);
});

test("batches keeps each repo's pulls together, in the order the repos come", () => {
  const pull = (repo, number) => ({ repo, number });
  assert.deepEqual(
    batches(
      [pull("a", 1), pull("b", 2), pull("a", 3), pull("a", 4)],
      2
    ).map((batch) => batch.map((p) => p.repo + p.number).join(",")),
    ["a1,a3", "a4", "b2"]
  );
});

test("a second press while one runs doesn't start another", async (t) => {
  let listings = 0;
  t.mock.method(gitManager, "getPullsToCompare", () => {
    listings++;
    return Promise.resolve([]);
  });
  const press = createRefreshAll({
    board: () => [],
    repos: [{ name: "test/repo-a" }],
    closedSince: () => CLOSED_SINCE,
  });

  const first = press.start();
  assert.equal(press.start(), null);
  await first;
  await press.start();

  assert.equal(listings, 2);
  assert.equal(press.progress().state, "done");
});

// The server's pacer sees every response but only a press takes slots, so a
// press must not be charged for the webhook refreshes since the last one.
test("each press takes its slots from a fresh pacer cursor", async (t) => {
  t.mock.method(gitManager, "getPullsToCompare", () =>
    Promise.resolve([listed({ number: 5 }), listed({ number: 6 })])
  );
  fakeGraphql(t);
  t.mock.method(dbManager, "updateAllPullData", () => Promise.resolve());
  const calls = [];
  const press = createRefreshAll({
    board: () => [],
    repos: [{ name: "test/repo-a" }],
    closedSince: () => CLOSED_SINCE,
    pacer: {
      restart: () => calls.push("restart"),
      claim: () => (calls.push("claim"), 0),
    },
  });

  await press.start();
  await press.start();

  // both pulls are one batch, one slot
  assert.deepEqual(calls, ["restart", "claim", "restart", "claim"]);
});

// Below the reserve the pacer can wait until the quota resets, most of an
// hour; the boards say so instead of sitting on "refreshing 0 of N".
test("a long pacer wait shows on the boards with when the press resumes", async (t) => {
  t.mock.method(gitManager, "getPullsToCompare", () =>
    Promise.resolve([listed({ number: 5 })])
  );
  fakeGraphql(t);
  t.mock.method(dbManager, "updateAllPullData", () => Promise.resolve());
  const slept = [];
  const progress = [];
  const press = createRefreshAll({
    board: () => [],
    repos: [{ name: "test/repo-a" }],
    closedSince: () => CLOSED_SINCE,
    pacer: { restart: () => {}, claim: () => 20 * 60 * 1000 },
    onProgress: (p) => progress.push(p),
    sleep: (ms) => Promise.resolve(slept.push(ms)),
  });

  const pressed = Date.now();
  await press.start();

  assert.deepEqual(slept, [20 * 60 * 1000]);
  const waiting = progress.find((p) => p.state === "waiting");
  assert.equal(waiting.done, 0);
  assert.equal(waiting.total, 1);
  assert.ok(waiting.until >= pressed + 20 * 60 * 1000);
  assert.equal(progress.at(-1).state, "done");
});
