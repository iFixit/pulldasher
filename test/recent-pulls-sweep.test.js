import { test } from "node:test";
import assert from "node:assert/strict";
import gitManager from "../lib/git-manager.js";
import dbManager from "../lib/db-manager.js";
import graphqlPulls from "../lib/graphql-pulls.js";
import { createRefresh, startRecentPullsSweep } from "../lib/refresh.js";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const START = Date.parse("2026-12-20T12:00:00Z");
const ago = (ms) => new Date(START - ms).toISOString();

// Lets every promise that can settle do so; setImmediate stays real.
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise(setImmediate);
};

/**
 * Hold the clock and stand in for GitHub search. `github.pulls` maps a key such
 * as "a/one#1" to its updated_at, and like the real search only the pulls
 * updated at or after `since` come back. `reads` lists every pull the sweeps
 * re-read; `github.failing` holds the ones that fail, `github.unsearchable` the
 * owners the search refuses.
 */
function setup(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: START });
  const github = { pulls: {}, failing: new Set(), unsearchable: new Set(), searches: [] };
  t.mock.method(gitManager, "searchUpdatedPulls", async (owner, since) => {
    github.searches.push(`${owner} ${since.toISOString()}`);
    if (github.unsearchable.has(owner)) throw new Error("422");
    return Object.entries(github.pulls)
      .filter(([key]) => key.startsWith(owner + "/"))
      .filter(([, updatedAt]) => Date.parse(updatedAt) >= since.getTime())
      .map(([key, updatedAt]) => {
        const [repo, number] = key.split("#");
        return { repo, number: Number(number), updatedAt };
      });
  });
  const reads = [];
  const refreshApi = {
    numbers: async (pulls) => {
      reads.push(...pulls.map((p) => `${p.repo}#${p.number}`));
      return {
        failedItems: pulls
          .filter((p) => github.failing.has(`${p.repo}#${p.number}`))
          .map(({ repo, number }) => ({ repo, number })),
      };
    },
  };
  return {
    github,
    reads,
    refreshApi,
    start: (repos = [{ name: "a/one" }]) => {
      startRecentPullsSweep(refreshApi, repos);
      return settle();
    },
    // advance the clock a sweep at a time
    sweeps: async (n) => {
      for (let i = 0; i < n; i++) {
        t.mock.timers.tick(20 * MINUTE);
        await settle();
      }
    },
  };
}

test("a sweep searches each owner once for the last day, now and every 20 minutes", async (t) => {
  const { github, start, sweeps } = setup(t);

  await start([{ name: "A/one" }, { name: "a/two" }, { name: "b/three" }]);
  await sweeps(1);

  assert.deepEqual(github.searches, [
    "a 2026-12-19T12:00:00.000Z",
    "b 2026-12-19T12:00:00.000Z",
    "a 2026-12-19T12:20:00.000Z",
    "b 2026-12-19T12:20:00.000Z",
  ]);
});

test("a pull is re-read once, and again only when its updated_at moves", async (t) => {
  const { github, reads, start, sweeps } = setup(t);
  github.pulls = { "a/one#1": ago(HOUR), "a/unlisted#2": ago(23 * HOUR) };

  await start();
  await sweeps(2);
  assert.deepEqual(reads, ["a/one#1", "a/unlisted#2"]);

  github.pulls["a/one#1"] = ago(-30 * MINUTE);
  await sweeps(2);
  assert.deepEqual(reads, ["a/one#1", "a/unlisted#2", "a/one#1"]);
});

test("a pull that failed is retried hours later, though it wasn't updated since", async (t) => {
  const { github, reads, start, sweeps } = setup(t);
  github.pulls = { "a/one#1": ago(3 * HOUR), "a/one#2": ago(3 * HOUR) };
  github.failing.add("a/one#1");

  await start();
  await sweeps(15); // five hours
  assert.equal(reads.filter((key) => key === "a/one#1").length, 16);

  github.failing.clear();
  await sweeps(3);
  assert.equal(reads.filter((key) => key === "a/one#1").length, 17);
  assert.equal(reads.filter((key) => key === "a/one#2").length, 1);
});

// The second process never got to a second sweep, and other pulls were saved
// after the outage. Neither shortens what the third one re-reads.
test("two restarts in a row still re-read the whole last day", async (t) => {
  const { github, reads, start } = setup(t);
  github.pulls = { "a/one#1": ago(20 * HOUR), "a/one#2": ago(MINUTE) };

  await start();
  t.mock.timers.tick(5 * MINUTE);
  await start();

  assert.deepEqual(reads, ["a/one#1", "a/one#2", "a/one#1", "a/one#2"]);
});

test("an owner that can't be searched is logged and doesn't stop the others", async (t) => {
  const { github, reads, start, sweeps } = setup(t);
  github.pulls = { "b/two#2": ago(HOUR) };
  github.unsearchable.add("gone");
  const logged = t.mock.method(console, "error", () => {});

  await start([{ name: "gone/one" }, { name: "b/two" }]);
  await sweeps(1);

  assert.deepEqual(reads, ["b/two#2"]);
  assert.deepEqual(
    logged.mock.calls.map((call) => call.arguments[1]),
    ["gone", "gone"]
  );
});

// Node's fetch gives up on a silent server after 5 minutes and git-manager
// retries it 5 times, so a hung call ends as a rejection after about 30. Until
// it does, no other sweep starts.
test("a hung call holds back the next sweep until it fails, then sweeps go on", async (t) => {
  const { github, refreshApi, start, sweeps } = setup(t);
  t.mock.method(console, "error", () => {});
  let giveUp;
  t.mock.method(refreshApi, "numbers", () => new Promise((_, reject) => (giveUp = reject)));

  await start();
  await sweeps(3);
  assert.equal(github.searches.length, 1);

  giveUp(new Error("no answer"));
  await settle();
  assert.equal(github.searches.length, 1);
  await sweeps(1);
  assert.equal(github.searches.length, 2);
});

// The real search can't return a pull from before the window. This one does, to
// show the sweep no longer remembers it.
test("a pull that left the window is forgotten", async (t) => {
  const { github, reads, start, sweeps } = setup(t);
  github.pulls = { "a/one#1": ago(HOUR) };
  await start();
  await sweeps(24 * 3);
  assert.deepEqual(reads, ["a/one#1"]);

  gitManager.searchUpdatedPulls.mock.mockImplementation(async () => [
    { repo: "a/one", number: 1, updatedAt: ago(HOUR) },
  ]);
  await sweeps(1);

  assert.deepEqual(reads, ["a/one#1", "a/one#1"]);
});

// Through the real refresh API: a failed save is matched to its search hit.
test("a pull whose save fails is re-read by the next sweep, a saved one isn't", async (t) => {
  const { github, sweeps } = setup(t);
  github.pulls = { "a/one#1": ago(HOUR), "a/one#2": ago(HOUR) };
  const batches = [];
  t.mock.method(graphqlPulls, "getPulls", async (repo, numbers) => {
    batches.push(numbers);
    return {
      records: numbers.map((number) => ({
        githubPull: { number, base: { repo: { full_name: repo } } },
      })),
      fallbacks: [],
    };
  });
  t.mock.method(graphqlPulls, "parse", async (record) => record.githubPull);
  t.mock.method(dbManager, "updateAllPullData", async (pull) => {
    if (pull.number === 1) throw new Error("db down");
  });
  t.mock.method(console, "error", () => {});
  const refreshApi = createRefresh();

  startRecentPullsSweep(refreshApi, [{ name: "a/one" }]);
  await settle();
  await sweeps(1);

  assert.deepEqual(batches, [[1, 2], [1]]);
});

/**
 * Search the owner "a" with the clock held: the throttling plugin spaces search
 * calls two seconds apart, so tick until the answer is in.
 */
async function search(t, since) {
  let pulls;
  gitManager.searchUpdatedPulls("a", new Date(since)).then((found) => (pulls = found));
  for (let i = 0; i < 60 && !pulls; i++) {
    await settle();
    t.mock.timers.tick(2000);
  }
  assert.ok(pulls, "the search never answered");
  return pulls;
}

/** Answer each search page with `page(number)`, linking to the next one. */
function fakeSearch(t, page) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const urls = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    urls.push(new URL(url));
    const number = Number(urls.at(-1).searchParams.get("page") || 1);
    const { next, ...body } = page(number);
    const link = `<https://api.github.com/search/issues?page=${number + 1}>; rel="next"`;
    return new Response(JSON.stringify(body), {
      headers: { "content-type": "application/json", ...(next ? { link } : {}) },
    });
  });
  return urls;
}
const hit = (number) => ({
  repository_url: "https://api.github.com/repos/a/one",
  number,
  updated_at: "2026-12-20T11:00:00Z",
});

test("the search reads every page and logs nothing when it has them all", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  const urls = fakeSearch(t, (page) => ({
    total_count: 2,
    incomplete_results: false,
    items: [hit(page)],
    next: page < 2,
  }));

  const pulls = await search(t, "2026-12-19T12:00:00.500Z");

  assert.deepEqual(pulls, [
    { repo: "a/one", number: 1, updatedAt: "2026-12-20T11:00:00Z" },
    { repo: "a/one", number: 2, updatedAt: "2026-12-20T11:00:00Z" },
  ]);
  assert.equal(urls[0].searchParams.get("q"), "user:a is:pr updated:>=2026-12-19T12:00:00Z");
  assert.equal(logged.mock.callCount(), 0);
});

test("a search cut short by its cap or a timeout says so and returns what it found", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  let answer = { total_count: 1807, incomplete_results: false, items: [hit(1)] };
  fakeSearch(t, () => answer);

  assert.equal((await search(t, START)).length, 1);
  answer = { total_count: 1, incomplete_results: true, items: [hit(1)] };
  assert.equal((await search(t, START)).length, 1);

  assert.deepEqual(
    logged.mock.calls.map((call) => call.arguments.slice(1)),
    [
      [1, 1807, "a", "2026-12-20T12:00:00Z", ""],
      [1, 1, "a", "2026-12-20T12:00:00Z", " (it timed out)"],
    ]
  );
});
