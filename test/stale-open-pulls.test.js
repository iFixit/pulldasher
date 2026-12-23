import { test } from "node:test";
import assert from "node:assert/strict";
import gitManager from "../lib/git-manager.js";
import dbManager from "../lib/db-manager.js";
import graphqlPulls from "../lib/graphql-pulls.js";
import { createRefresh, findMissingOpenPulls, findStaleOpenPulls } from "../lib/refresh.js";

const githubPull = (repo, number) => ({ number, base: { repo: { full_name: repo } } });

// A GraphQL record as lib/graphql-pulls.js reads one, which parses to itself.
const record = (repo, number, state = "open") => ({
  githubPull: { ...githubPull(repo, number), state },
});

/**
 * Stand in for GraphQL: `listing(repo)` is the repo's open pulls (or throws),
 * `read(repo, number)` a pull by number: a state, or null to leave it to REST.
 * Records which pulls were read by number.
 */
function fakeGraphql(t, { listing = () => [], read = () => "closed" } = {}) {
  const readByNumber = [];
  t.mock.method(graphqlPulls, "listPulls", async (repo, { onPage }) => {
    await onPage({ records: listing(repo).map((n) => record(repo, n)), fallbacks: [] });
  });
  t.mock.method(graphqlPulls, "getPulls", async (repo, numbers) => {
    const page = { records: [], fallbacks: [] };
    for (const number of numbers) {
      readByNumber.push(`${repo}#${number}`);
      const state = read(repo, number);
      if (state) page.records.push(record(repo, number, state));
      else page.fallbacks.push({ repo, number });
    }
    return page;
  });
  t.mock.method(graphqlPulls, "parse", (r) => Promise.resolve(r.githubPull));
  return readByNumber;
}

test("findStaleOpenPulls keeps DB-open pulls missing from a successful listing", () => {
  const dbOpenPulls = [
    { repo: "test/repo-a", number: 1 },
    { repo: "test/repo-a", number: 2 },
    { repo: "test/repo-b", number: 3 },
    { repo: "Test/Repo-C", number: 4 },
  ];

  const stale = findStaleOpenPulls(
    dbOpenPulls,
    [githubPull("test/repo-a", 1)],
    ["test/repo-a", "test/repo-c"]
  );

  assert.deepEqual(stale, [
    { repo: "test/repo-a", number: 2 },
    { repo: "Test/Repo-C", number: 4 },
  ]);
});

test("findMissingOpenPulls keeps listed pulls the DB doesn't hold as open", () => {
  const listed = [githubPull("Test/Repo-A", 1), githubPull("test/repo-a", 2)];

  const missing = findMissingOpenPulls([{ repo: "test/repo-a", number: 1 }], listed);

  assert.deepEqual(missing, [githubPull("test/repo-a", 2)]);
});

// A pull whose close webhook was lost stays open in the DB. openPulls refetches it,
// skipping repos whose listing failed and reporting a refetch that fails.
test("openPulls refetches pulls the DB holds as open that GitHub no longer lists", async (t) => {
  const readByNumber = fakeGraphql(t, {
    listing: (repo) => {
      if (repo === "test/repo-b") throw new Error("transient 502");
      return repo === "test/repo-a" ? [1] : [];
    },
    // GraphQL can't answer for #4, and REST then fails too
    read: (repo, number) => (number === 4 ? null : "closed"),
  });
  t.mock.method(console, "error", () => {});
  t.mock.method(dbManager, "getOpenPullIds", () =>
    Promise.resolve([
      { repo: "test/repo-a", number: 1 },
      { repo: "test/repo-a", number: 2 },
      { repo: "test/repo-b", number: 3 },
      { repo: "test/repo-c", number: 4 },
    ])
  );
  const fetched = [];
  t.mock.method(gitManager, "getPull", (repo, number) => {
    fetched.push(`${repo}#${number}`);
    return Promise.reject(new Error("transient 500"));
  });
  const saved = [];
  t.mock.method(gitManager, "parse", (response) => Promise.resolve(response));
  t.mock.method(dbManager, "updateAllPullData", (pull) => {
    saved.push(`${pull.base.repo.full_name}#${pull.number}`);
    return Promise.resolve();
  });

  const result = await createRefresh().openPulls();

  assert.deepEqual(readByNumber, ["test/repo-a#2", "test/repo-c#4"]);
  assert.deepEqual(fetched, ["test/repo-c#4"]);
  assert.deepEqual(saved, ["test/repo-a#1", "test/repo-a#2"]);
  assert.deepEqual(result, {
    failedRepos: ["test/repo-b"],
    failedItems: [{ repo: "test/repo-c", number: 4 }],
  });
});

// The server calls openPulls at startup without handling its promise, so a DB
// failure while looking for stale pulls must not reject.
test("openPulls still resolves when the DB can't list open pulls", async (t) => {
  const readByNumber = fakeGraphql(t);
  t.mock.method(dbManager, "getOpenPullIds", () => Promise.reject(new Error("db down")));
  t.mock.method(console, "error", () => {});

  const result = await createRefresh().openPulls();

  assert.deepEqual(readByNumber, []);
  assert.deepEqual(result, { failedRepos: [], failedItems: [] });
});

// Org repos left out of config.repos only get pulls by webhook, so a lost close
// there stayed open for good (iFixit/ops#1055). The repair lists them too, and a
// repo whose listing fails proves nothing about its pulls, but is reported.
test("reconcileOpenPulls refetches stale open pulls in repos outside config.repos", async (t) => {
  const listed = [];
  t.mock.method(gitManager, "getOpenPulls", (repo) => {
    listed.push(repo);
    if (repo === "test/gone") return Promise.reject(new Error("404"));
    return Promise.resolve(repo === "Test/Untracked" ? [githubPull(repo, 6)] : []);
  });
  t.mock.method(dbManager, "getOpenPullIds", () =>
    Promise.resolve([
      { repo: "Test/Untracked", number: 5 },
      { repo: "test/untracked", number: 6 },
      { repo: "test/gone", number: 7 },
    ])
  );
  t.mock.method(console, "error", () => {});
  const readByNumber = fakeGraphql(t);
  t.mock.method(dbManager, "updateAllPullData", () => Promise.resolve());

  const result = await createRefresh().reconcileOpenPulls();

  assert.deepEqual(listed.sort(), [
    "Test/Untracked",
    "test/gone",
    "test/repo-a",
    "test/repo-b",
    "test/repo-c",
  ]);
  assert.deepEqual(readByNumber, ["Test/Untracked#5"]);
  assert.deepEqual(result, { failedRepos: ["test/gone"], failedItems: [] });
});

// A pull open on GitHub that the DB doesn't hold open is read by number, a
// batch per repo, not listed again.
test("reconcileOpenPulls reads the pulls the DB is missing a GraphQL batch per repo", async (t) => {
  t.mock.method(gitManager, "getOpenPulls", (repo) =>
    Promise.resolve(
      repo === "test/repo-a" ? [githubPull(repo, 1), githubPull(repo, 2)] : []
    )
  );
  t.mock.method(dbManager, "getOpenPullIds", () => Promise.resolve([]));
  const batches = [];
  t.mock.method(graphqlPulls, "getPulls", async (repo, numbers) => {
    batches.push(`${repo} ${numbers.join(",")}`);
    return { records: numbers.map((n) => record(repo, n)), fallbacks: [] };
  });
  t.mock.method(graphqlPulls, "parse", (r) => Promise.resolve(r.githubPull));
  const saved = [];
  t.mock.method(dbManager, "updateAllPullData", (pull) => {
    saved.push(`${pull.base.repo.full_name}#${pull.number}`);
    return Promise.resolve();
  });

  const result = await createRefresh().reconcileOpenPulls();

  assert.deepEqual(batches, ["test/repo-a 1,2"]);
  assert.deepEqual(saved, ["test/repo-a#1", "test/repo-a#2"]);
  assert.deepEqual(result, { failedRepos: [], failedItems: [] });
});

test("allPulls reports a null node GraphQL gave no number for, without keeping the listing", async (t) => {
  t.mock.method(graphqlPulls, "listPulls", async (repo, { onPage }) => {
    await onPage({ records: [record(repo, 1)], fallbacks: [], dropped: 1 });
  });
  t.mock.method(graphqlPulls, "parse", (r) => Promise.resolve(r.githubPull));
  t.mock.method(dbManager, "updateAllPullData", async () => {});
  t.mock.method(console, "error", () => {});

  const result = await createRefresh().allPulls([{ name: "test/repo-a" }]);

  assert.deepEqual(result.failedItems, [{ repo: "test/repo-a", number: "unknown" }]);
});

// The clamped-id repair refreshes thousands of pulls by number: each batch is
// saved before the next is read, the caller hears about each one, and a pull
// GitHub answers 404 for is told apart from one that failed for a while.
test("numbers saves a batch at a time and says which failures are unreachable", async (t) => {
  const order = [];
  t.mock.method(graphqlPulls, "getPulls", async (repo, numbers) => {
    order.push(`read ${numbers.join(",")}`);
    return {
      records: numbers.filter((n) => n !== 60 && n !== 61).map((n) => record(repo, n)),
      fallbacks: numbers.filter((n) => n === 60 || n === 61).map((number) => ({ repo, number })),
    };
  });
  t.mock.method(graphqlPulls, "parse", (r) => Promise.resolve(r.githubPull));
  t.mock.method(gitManager, "getPull", (repo, number) =>
    Promise.reject(
      number === 60
        ? Object.assign(new Error("Not Found"), { status: 404 })
        : Object.assign(new Error("API rate limit exceeded"), { status: 403 })
    )
  );
  t.mock.method(dbManager, "updateAllPullData", async (pull) => {
    order.push(`save ${pull.number}`);
  });
  t.mock.method(console, "error", () => {});
  const pulls = Array.from({ length: 62 }, (_, i) => ({ repo: "test/repo-a", number: i + 1 }));
  const batches = [];

  const { failedItems } = await createRefresh().numbers(pulls, {
    onBatch: async ({ repo, numbers, failed }) =>
      batches.push(`${repo} ${numbers.length} ${failed.map((f) => f.number).join(",")}`),
  });

  const reads = order.filter((step) => step.startsWith("read"));
  assert.equal(reads.length, 3);
  // the first batch is saved before the second is read
  assert.ok(order.indexOf("save 25") < order.indexOf(reads[1]));
  assert.deepEqual(batches, ["test/repo-a 25 ", "test/repo-a 25 ", "test/repo-a 12 60,61"]);
  assert.deepEqual(failedItems, [
    { repo: "test/repo-a", number: 60, status: 404, unreachable: true },
    { repo: "test/repo-a", number: 61, status: 403 },
  ]);
});
