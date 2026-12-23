import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import gitManager from "../lib/git-manager.js";
import graphqlPulls, { getPulls, listPulls, listUpdatedSince } from "../lib/graphql-pulls.js";
import { rememberHints } from "../lib/input-hints.js";
import { createPacer } from "../lib/pacer.js";
import DBPull from "../models/db_pull.js";
import DBComment from "../models/db_comment.js";
import DBReview from "../models/db_review.js";
import DBLabel from "../models/db_label.js";
import DBStatus from "../models/db_status.js";
import DBSignature from "../models/db_signature.js";
import Signature from "../models/signature.js";

// What GitHub answered for five iFixit/pulldasher pulls, over REST and over
// GraphQL, recorded by test/fixtures/graphql-pulls/record.js.
const recorded = JSON.parse(
  readFileSync(new URL("./fixtures/graphql-pulls/pulls.json", import.meta.url))
);

/**
 * Stand in for api.github.com. REST answers by method and path; GraphQL by
 * `graphql({ query, variables })`, which returns GitHub's whole answer: one
 * with errors rejects the way Octokit's does, with the data that came back.
 * GraphQL is faked at gitManager.graphql, past Octokit's throttle, which
 * spaces queries a second apart. Every call is recorded.
 */
function fakeGithub(t, { rest = {}, graphql = () => null }) {
  const calls = [];
  t.mock.method(gitManager, "graphql", async (query, variables) => {
    calls.push({ graphql: { query, variables } });
    const answer = graphql({ query, variables });
    if (answer.errors) {
      throw Object.assign(new Error(answer.errors[0].message), answer);
    }
    return answer.data;
  });
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    const { pathname, search } = new URL(
      typeof url === "string" ? url : url.url
    );
    const key = `${init.method || "GET"} ${pathname}${search}`;
    calls.push(key);
    const answer = rest[key];
    if (!answer) {
      return json(404, { message: "Not Found" });
    }
    return json(answer.status, answer.body, answer.link);
  });
  return calls;
}

function json(status, body, link) {
  const headers = { "content-type": "application/json" };
  if (link) headers.link = link;
  return new Response(JSON.stringify(body), { status, headers });
}

/** The rows updateAllPullData writes for a Pull, in a fixed order. */
function rows(pull) {
  const sorted = (list) =>
    list.map((row) => JSON.stringify(row)).sort();
  return {
    pull: new DBPull(pull).data,
    comments: sorted(pull.comments.map((c) => new DBComment(c).data)),
    reviews: sorted(pull.reviews.map((r) => new DBReview(r).data)),
    labels: sorted(pull.labels.map((l) => new DBLabel(l).data)),
    statuses: sorted(pull.commitStatuses.map((s) => new DBStatus(s).data)),
    // inserted in this order, after a sort on the date
    signatures: [...pull.signatures]
      .sort(Signature.compare)
      .map((s) => new DBSignature(s).data),
  };
}

// The hints memo would let the second path skip the files; point it at another
// head so each path reads them.
function forgetHints() {
  for (const number of recorded.numbers) {
    rememberHints(recorded.repo, number, "another-head", []);
  }
}

test("a GraphQL batch writes the same rows as REST for every recorded pull", async (t) => {
  fakeGithub(t, {
    rest: recorded.rest,
    graphql: () => recorded.graphql[0].body,
  });

  forgetHints();
  const rest = new Map();
  for (const number of recorded.numbers) {
    const pull = await gitManager.parse(
      await gitManager.getPull(recorded.repo, number)
    );
    rest.set(number, rows(pull));
  }

  forgetHints();
  const { records, fallbacks } = await getPulls(
    recorded.repo,
    recorded.numbers
  );
  assert.deepEqual(fallbacks, []);
  assert.deepEqual(
    records.map((r) => r.githubPull.number),
    recorded.numbers
  );
  for (const record of records) {
    const pull = await graphqlPulls.parse(record);
    assert.deepEqual(
      rows(pull),
      rest.get(record.githubPull.number),
      `pull #${record.githubPull.number}`
    );
  }
});

test("a pull whose head repo was deleted refreshes over REST and GraphQL alike", async (t) => {
  // GitHub answers null for the repo on both APIs
  const { rest, graphql } = structuredClone(recorded);
  const [number] = recorded.numbers;
  rest[`GET /repos/${recorded.repo}/pulls/${number}`].body.head.repo = null;
  const answer = graphql[0].body;
  for (const pull of Object.values(answer.data.repository)) {
    if (pull.number === number) pull.headRepository = null;
  }
  fakeGithub(t, { rest, graphql: () => answer });

  forgetHints();
  const overRest = await gitManager.parse(
    await gitManager.getPull(recorded.repo, number)
  );
  forgetHints();
  const { records } = await getPulls(recorded.repo, recorded.numbers);
  const overGraphql = await graphqlPulls.parse(
    records.find((r) => r.githubPull.number === number)
  );

  assert.equal(overRest.data.head.repo, null);
  assert.equal(overGraphql.data.head.repo, null);
  assert.deepEqual(rows(overGraphql), rows(overRest));
});

test("the GraphQL path asks REST nothing but who the bot is", async (t) => {
  const calls = fakeGithub(t, {
    rest: recorded.rest,
    graphql: () => recorded.graphql[0].body,
  });
  forgetHints();

  const { records } = await getPulls(recorded.repo, recorded.numbers);
  for (const record of records) await graphqlPulls.parse(record);

  const restCalls = calls.filter((call) => typeof call === "string");
  assert.ok(
    restCalls.every((call) => call === "GET /user"),
    restCalls.join()
  );
  assert.equal(calls.length - restCalls.length, 1, "one GraphQL query");
});

// A small pull as GraphQL answers for it, for the tests below to vary.
function node(number, overrides = {}) {
  const page = (nodes, more = false) => ({
    pageInfo: { hasNextPage: more, endCursor: more ? "c1" : null },
    nodes,
  });
  return {
    number,
    state: "OPEN",
    title: "t",
    body: "",
    isDraft: false,
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-02T00:00:00Z",
    closedAt: null,
    mergedAt: null,
    mergeable: "MERGEABLE",
    additions: 1,
    deletions: 1,
    changedFiles: 1,
    baseRefName: "master",
    headRefName: "f",
    headRefOid: "abc",
    baseRepository: { nameWithOwner: "test/repo-a" },
    headRepository: { name: "repo-a", owner: { login: "test" } },
    milestone: null,
    author: { __typename: "User", login: "author", databaseId: 5 },
    assignees: page([]),
    reviewRequests: page([]),
    labels: page([]),
    comments: page([]),
    reviews: page([]),
    reviewThreads: page([]),
    timelineItems: page([]),
    files: { totalCount: 1, nodes: [{ path: "README.md" }] },
    commits: {
      totalCount: 1,
      nodes: [
        {
          commit: {
            oid: "abc",
            committedDate: "2026-12-01T00:00:00Z",
            message: "m",
            parents: { totalCount: 1 },
          },
        },
      ],
    },
    headCommit: {
      nodes: [
        {
          commit: {
            id: "C_abc",
            oid: "abc",
            committedDate: "2026-12-01T00:00:00Z",
            status: null,
            statusCheckRollup: null,
          },
        },
      ],
    },
    ...overrides,
  };
}

const rateLimit = (cost = 1) => ({
  cost,
  remaining: 4000,
  resetAt: "2099-01-01T00:00:00Z",
  used: 1000,
});

const comment = (id, login = "someone", typename = "User") => ({
  fullDatabaseId: String(id),
  body: "CR :+1:",
  createdAt: "2026-12-01T01:00:00Z",
  author: { __typename: typename, login, databaseId: id },
});

test("a list longer than a page is read to its end, a page per query", async (t) => {
  const first = node(7, {
    comments: {
      pageInfo: { hasNextPage: true, endCursor: "c1" },
      nodes: [comment(1)],
    },
  });
  const calls = fakeGithub(t, {
    graphql: ({ variables }) => {
      if (variables.number === 7 && variables.after === "c1") {
        return {
          data: {
            rateLimit: rateLimit(),
            repository: {
              pullRequest: {
                comments: {
                  pageInfo: { hasNextPage: true, endCursor: "c2" },
                  nodes: [comment(2)],
                },
              },
            },
          },
        };
      }
      if (variables.after === "c2") {
        return {
          data: {
            rateLimit: rateLimit(),
            repository: {
              pullRequest: {
                comments: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [comment(3)],
                },
              },
            },
          },
        };
      }
      return {
        data: { rateLimit: rateLimit(), repository: { p0: first } },
      };
    },
  });

  const { records } = await getPulls("test/repo-a", [7]);

  assert.deepEqual(
    records[0].fetched.comments.map((c) => c.id),
    [1, 2, 3]
  );
  assert.equal(calls.filter((c) => c.graphql).length, 3);
});

test("a pull GitHub couldn't answer for is left to REST, and the rest of the batch stands", async (t) => {
  fakeGithub(t, {
    graphql: () => ({
      data: {
        rateLimit: rateLimit(),
        repository: { p0: node(1), p1: null, p2: node(3) },
      },
      errors: [
        {
          type: "NOT_FOUND",
          path: ["repository", "p1"],
          message: "Could not resolve to a PullRequest with the number of 2.",
        },
      ],
    }),
  });

  const { records, fallbacks } = await getPulls("test/repo-a", [1, 2, 3]);

  assert.deepEqual(
    records.map((r) => r.githubPull.number),
    [1, 3]
  );
  assert.deepEqual(fallbacks, [{ repo: "test/repo-a", number: 2 }]);
});

test("a pull whose head commit the query didn't reach is left to REST", async (t) => {
  fakeGithub(t, {
    graphql: () => ({
      data: {
        rateLimit: rateLimit(),
        repository: { p0: node(1, { headRefOid: "pushed-since" }) },
      },
    }),
  });

  const { records, fallbacks } = await getPulls("test/repo-a", [1]);

  assert.deepEqual(records, []);
  assert.deepEqual(fallbacks, [{ repo: "test/repo-a", number: 1 }]);
});

test("a batch GitHub refuses whole is left to REST", async (t) => {
  t.mock.method(console, "error", () => {});
  fakeGithub(t, {
    graphql: () => ({ errors: [{ message: "Something went wrong" }] }),
  });

  const { records, fallbacks } = await getPulls("test/repo-a", [1, 2]);

  assert.deepEqual(records, []);
  assert.deepEqual(fallbacks, [
    { repo: "test/repo-a", number: 1 },
    { repo: "test/repo-a", number: 2 },
  ]);
});

test("bots get REST's [bot] login, and review requests split into people and teams", async (t) => {
  fakeGithub(t, {
    graphql: () => ({
      data: {
        rateLimit: rateLimit(),
        repository: {
          p0: node(1, {
            comments: {
              pageInfo: { hasNextPage: false },
              nodes: [comment(9, "github-actions", "Bot")],
            },
            reviewRequests: {
              pageInfo: { hasNextPage: false },
              nodes: [
                {
                  requestedReviewer: {
                    __typename: "User",
                    login: "reviewer",
                    databaseId: 3,
                  },
                },
                { requestedReviewer: { __typename: "Team", slug: "devs" } },
              ],
            },
            mergeable: "CONFLICTING",
            state: "MERGED",
          }),
        },
      },
    }),
  });

  const [{ githubPull, fetched }] = (await getPulls("test/repo-a", [1]))
    .records;

  assert.deepEqual(fetched.comments[0].user, {
    login: "github-actions[bot]",
    id: 9,
  });
  assert.deepEqual(
    githubPull.requested_reviewers.map((r) => r.login),
    ["reviewer"]
  );
  assert.deepEqual(githubPull.requested_teams, [{ slug: "devs" }]);
  assert.equal(githubPull.mergeable, false);
  assert.equal(githubPull.state, "closed");
});

// REST lists at most 250 commits, oldest first; the stamp check gives up at
// 250, so the follow-up reads that many and no more.
test("a pull with more commits than a page reads them from the first, up to REST's 250", async (t) => {
  const commit = (i) => ({
    commit: {
      oid: "c" + i,
      committedDate: "2026-12-01T00:00:00Z",
      message: "m" + i + "\nbody",
      parents: { totalCount: 1 },
    },
  });
  const pages = [];
  fakeGithub(t, {
    graphql: ({ variables }) => {
      if (variables.number) {
        pages.push(variables.after);
        const start = variables.after ? Number(variables.after) : 0;
        const nodes = Array.from({ length: 100 }, (_, i) => commit(start + i));
        return {
          data: {
            rateLimit: rateLimit(),
            repository: {
              pullRequest: {
                commits: {
                  pageInfo: { hasNextPage: true, endCursor: String(start + 100) },
                  nodes,
                },
              },
            },
          },
        };
      }
      return {
        data: {
          rateLimit: rateLimit(),
          repository: {
            p0: node(1, {
              commits: { totalCount: 400, nodes: [commit(399)] },
            }),
          },
        },
      };
    },
  });

  const [record] = (await getPulls("test/repo-a", [1])).records;
  const commits = await record.fetched.loadCommits();

  assert.deepEqual(pages, [null, "100", "200"]);
  assert.equal(commits.length, 250);
  assert.equal(commits[0].commit.message, "m0");
});

// A fine-grained token can't read check runs (1accc56c): GitHub answers the
// rollup with FORBIDDEN, so the batch is asked again without it and the
// checks come over REST, as parse reads them.
test("a token that can't read check runs reads them over REST instead", async (t) => {
  const asked = [];
  const calls = fakeGithub(t, {
    rest: {
      "GET /repos/test/repo-a/commits/abc/check-runs?per_page=100": {
        status: 200,
        body: {
          total_count: 1,
          check_runs: [
            {
              name: "lint",
              status: "completed",
              conclusion: "success",
              html_url: "https://example.test/lint",
              started_at: "2026-12-01T00:00:00Z",
              completed_at: "2026-12-01T00:01:00Z",
            },
          ],
        },
      },
    },
    graphql: ({ variables }) => {
      asked.push(variables.withChecks);
      if (variables.withChecks) {
        return {
          data: { rateLimit: rateLimit(), repository: { p0: node(1) } },
          errors: [
            {
              type: "FORBIDDEN",
              path: ["repository", "p0", "headCommit", "nodes", 0, "commit", "statusCheckRollup"],
              message: "Resource not accessible by personal access token",
            },
          ],
        };
      }
      const pull = node(1);
      delete pull.headCommit.nodes[0].commit.statusCheckRollup;
      return { data: { rateLimit: rateLimit(), repository: { p0: pull } } };
    },
  });

  const [record] = (await getPulls("test/repo-a", [1])).records;
  const second = (await getPulls("test/repo-a", [1])).records[0];

  assert.deepEqual(asked, [true, false, false]);
  assert.equal(record.fetched.jobRuns[0].name, "lint");
  assert.equal(second.fetched.jobRuns[0].name, "lint");
  assert.ok(calls.includes("GET /repos/test/repo-a/commits/abc/check-runs?per_page=100"));
});

// Each batch waits for its slot, and pays for it in the points GitHub says
// it cost.
test("listPulls reads a batch per pacer slot and feeds the pacer each query's rateLimit", async (t) => {
  fakeGithub(t, {
    graphql: ({ variables }) => ({
      data: {
        rateLimit: {
          cost: 12,
          remaining: 3000,
          resetAt: "2099-01-01T00:00:00Z",
          used: variables.after ? 2012 : 2000,
        },
        repository: {
          pullRequests: {
            pageInfo: {
              hasNextPage: !variables.after,
              endCursor: variables.after ? null : "p2",
            },
            nodes: [node(variables.after ? 2 : 1)],
          },
        },
      },
    }),
  });
  const pacer = createPacer({ resource: "graphql", reserve: 1000 });
  const seen = [];
  const observe = t.mock.method(pacer, "observeGraphql");
  const claim = t.mock.method(pacer, "claim");
  const pages = [];

  await listPulls("test/repo-a", {
    pacer,
    sleep: async (ms) => seen.push(ms),
    onPage: async (page) =>
      pages.push(page.records.map((r) => r.githubPull.number)),
  });

  assert.deepEqual(pages, [[1], [2]]);
  assert.equal(claim.mock.callCount(), 2);
  assert.deepEqual(
    observe.mock.calls.map((c) => c.arguments[0].used),
    [2000, 2012]
  );
  assert.equal(seen.length, 2);
});

// GraphQL says UNKNOWN for a pull nobody looked at lately, where REST's
// pulls.get works it out; writing null would hide a conflict. The first read
// starts GitHub's check, so the batch asks again, then pulls.get.
test("an open pull's unknown mergeability is asked again, then read over REST", async (t) => {
  const asked = [];
  const calls = fakeGithub(t, {
    rest: {
      "GET /repos/test/repo-a/pulls/2": {
        status: 200,
        body: { number: 2, mergeable: true },
      },
    },
    graphql: ({ query }) => {
      if (query.includes("{ mergeable }")) {
        asked.push(query.match(/number: \d+/g).join());
        return {
          data: {
            rateLimit: rateLimit(),
            repository: {
              p0: { mergeable: "CONFLICTING" },
              p1: { mergeable: "UNKNOWN" },
            },
          },
        };
      }
      return {
        data: {
          rateLimit: rateLimit(),
          repository: {
            p0: node(1, { mergeable: "UNKNOWN" }),
            p1: node(2, { mergeable: "UNKNOWN" }),
            p2: node(3, { mergeable: "UNKNOWN", state: "MERGED" }),
          },
        },
      };
    },
  });

  const { records } = await getPulls("test/repo-a", [1, 2, 3]);

  assert.deepEqual(asked, ["number: 1,number: 2"]);
  assert.deepEqual(
    records.map((r) => r.githubPull.mergeable),
    [false, true, null]
  );
  assert.deepEqual(
    calls.filter((c) => typeof c === "string"),
    ["GET /repos/test/repo-a/pulls/2"]
  );
});

test("listPulls counts a null node it has no number for as dropped", async (t) => {
  fakeGithub(t, {
    graphql: () => ({
      data: {
        rateLimit: rateLimit(),
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [node(1), null],
          },
        },
      },
    }),
  });
  const pages = [];

  await listPulls("test/repo-a", { onPage: async (page) => pages.push(page) });

  assert.equal(pages[0].records.length, 1);
  assert.deepEqual(pages[0].fallbacks, []);
  assert.equal(pages[0].dropped, 1);
});

test("a null repository sends every number to REST instead of throwing", async (t) => {
  fakeGithub(t, {
    graphql: () => ({ data: { rateLimit: rateLimit(), repository: null } }),
  });

  const { records, fallbacks } = await getPulls("test/repo-a", [1, 2]);

  assert.deepEqual(records, []);
  assert.deepEqual(fallbacks, [
    { repo: "test/repo-a", number: 1 },
    { repo: "test/repo-a", number: 2 },
  ]);
});

test("an EXPECTED status is written as pending, which the enum accepts", async (t) => {
  const context = (state, name) => ({
    state,
    description: "d",
    targetUrl: null,
    context: name,
    createdAt: "2026-12-01T00:00:00Z",
  });
  const base = node(1).headCommit.nodes[0].commit;
  fakeGithub(t, {
    graphql: () => ({
      data: {
        rateLimit: rateLimit(),
        repository: {
          p0: node(1, {
            headCommit: {
              nodes: [
                {
                  commit: {
                    ...base,
                    status: {
                      contexts: [context("EXPECTED", "a"), context("SUCCESS", "b")],
                    },
                  },
                },
              ],
            },
          }),
        },
      },
    }),
  });

  const [record] = (await getPulls("test/repo-a", [1])).records;

  assert.deepEqual(
    record.fetched.commitStatuses.map((s) => s.state),
    ["pending", "success"]
  );
});

// The repair of clamped ids reads which pulls changed since the clamp began
// by GitHub's updatedAt: comment and review webhooks never touch the DB's
// date_updated. Newest first, it stops at the first pull older than that.
test("listUpdatedSince reads numbers newest first and stops at the first older pull", async (t) => {
  const asked = [];
  fakeGithub(t, {
    graphql: ({ query, variables }) => {
      asked.push(variables.after);
      assert.match(query, /orderBy: \{ field: UPDATED_AT, direction: DESC \}/);
      const nodes = variables.after
        ? [
            { number: 3, updatedAt: "2026-05-01T00:00:00Z" },
            { number: 1, updatedAt: "2026-03-01T00:00:00Z" },
          ]
        : [
            { number: 9, updatedAt: "2026-07-01T00:00:00Z" },
            { number: 4, updatedAt: "2026-06-01T00:00:00Z" },
          ];
      return {
        data: {
          rateLimit: rateLimit(),
          repository: {
            pullRequests: {
              pageInfo: { hasNextPage: true, endCursor: "c" + asked.length },
              nodes,
            },
          },
        },
      };
    },
  });

  const numbers = await listUpdatedSince(
    "test/repo-a",
    Date.parse("2026-04-01T00:00:00Z") / 1000,
    { sleep: async () => {} }
  );

  assert.deepEqual(numbers, [9, 4, 3]);
  assert.deepEqual(asked, [null, "c1"]);
});

test("listUpdatedSince marks a repo GitHub can't find as unreachable", async (t) => {
  fakeGithub(t, {
    graphql: () => ({
      data: { rateLimit: rateLimit(), repository: null },
      errors: [{ type: "NOT_FOUND", path: ["repository"], message: "Could not resolve" }],
    }),
  });

  await assert.rejects(
    listUpdatedSince("test/gone", 0, { sleep: async () => {} }),
    (err) => err.unreachable === true
  );
});

test("listUpdatedSince fails, not unreachable, on a partial answer", async (t) => {
  fakeGithub(t, {
    graphql: () => ({
      data: {
        rateLimit: rateLimit(),
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [{ number: 2, updatedAt: "2026-07-01T00:00:00Z" }, null],
          },
        },
      },
      errors: [{ type: "INTERNAL", path: ["repository", "pullRequests", "nodes", 1], message: "oops" }],
    }),
  });

  await assert.rejects(
    listUpdatedSince("test/repo-a", 0, { sleep: async () => {} }),
    (err) => !err.unreachable
  );
});
