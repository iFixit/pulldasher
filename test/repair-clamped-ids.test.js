import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { format } from "node:util";
import mysql from "mysql2/promise";
import {
  CLAMPED,
  createClampStore,
  fileState,
  repairClampedIds,
} from "../lib/repair-clamped-ids.js";

const DAY = 24 * 3600;
const APRIL = Date.parse("2026-04-20T00:00:00Z") / 1000;
const MAY = Date.parse("2026-05-10T00:00:00Z") / 1000;
const OCTOBER = Date.parse("2026-10-05T00:00:00Z") / 1000;

/**
 * A fake of the SQL the repair runs (createClampStore). `rows` are the
 * clamped rows ({ kind, repo, number, isPull }), `starts` the date of the
 * newest rows under 2^32 per kind, `candidates` what the DB holds as worth a
 * refresh (open, or with a dated comment, review or signature after `from`).
 * Records the calls that take arguments.
 */
function fakeStore({ sqlMode = "NO_ENGINE_SUBSTITUTION", rows = [], starts = {}, candidates = [] } = {}) {
  const calls = [];
  return {
    calls,
    deleted: false,
    async sqlMode() {
      return sqlMode;
    },
    async clampedRows() {
      return rows.map((r) => ({ rows: 1, ...r }));
    },
    async clampStart(kind) {
      calls.push(`start ${kind}`);
      return starts[kind] ?? null;
    },
    async candidatePulls(repos, from) {
      calls.push(`candidates ${repos.join(",")} ${from}`);
      const wanted = new Set(repos.map((r) => r.toLowerCase()));
      return candidates.filter((p) => wanted.has(p.repo.toLowerCase()));
    },
    async deleteClamped() {
      this.deleted = true;
      return [
        { table: "comments", deleted: rows.filter((r) => /comments/.test(r.kind)).length },
        { table: "reviews", deleted: rows.filter((r) => r.kind === "reviews").length },
        { table: "pull_signatures", deleted: rows.filter((r) => r.kind === "signatures").length },
      ];
    },
  };
}

/**
 * A fake GitHub behind the refresh API. `pulls` maps "repo#number" to the
 * pull's updatedAt (unix seconds); a number not in it answers 404, as GitHub
 * does for an issue's number or a deleted pull. `gone` repos answer NOT_FOUND
 * to the listing, `listFails` ones a 502; `flaky` pulls fail with a 502 the
 * first time.
 */
function fakeGithub({ pulls = {}, gone = [], listFails = [], flaky = [] } = {}) {
  const refreshed = [];
  const listed = [];
  const attempts = new Map();
  return {
    refreshed,
    listed,
    async listUpdatedSince(repo, since) {
      listed.push(`${repo} ${since}`);
      if (gone.includes(repo.toLowerCase())) {
        throw Object.assign(new Error("Could not resolve to a Repository"), { unreachable: true });
      }
      if (listFails.includes(repo.toLowerCase())) throw new Error("502 Bad Gateway");
      return Object.entries(pulls)
        .filter(([key, at]) => key.startsWith(repo.toLowerCase() + "#") && at >= since)
        .sort((a, b) => b[1] - a[1])
        .map(([key]) => Number(key.split("#")[1]));
    },
    async numbers(list, { onBatch } = {}) {
      const failedItems = [];
      for (const { repo, number } of list) {
        const key = `${repo.toLowerCase()}#${number}`;
        const n = (attempts.get(key) || 0) + 1;
        attempts.set(key, n);
        let failed = null;
        if (flaky.includes(key) && n === 1) failed = { repo, number, status: 502 };
        else if (!(key in pulls)) failed = { repo, number, status: 404, unreachable: true };
        if (failed) failedItems.push(failed);
        else refreshed.push(key);
        if (onBatch) await onBatch({ repo, numbers: [number], failed: failed ? [failed] : [] });
      }
      return { failedItems };
    },
  };
}

function memoryState() {
  return {
    saved: null,
    async load() {
      return this.saved && JSON.parse(JSON.stringify(this.saved));
    },
    async save(state) {
      this.saved = JSON.parse(JSON.stringify(state));
    },
    async clear() {
      this.saved = null;
    },
  };
}

function quiet(t) {
  const out = [];
  t.mock.method(console, "log", (...args) => out.push(format(...args)));
  t.mock.method(console, "error", (...args) => out.push(format(...args)));
  return out;
}

// org/app: the clamped issue-comment row was last written by issue #3, the
// clamped review by pull #5. #6 had a comment overwritten in July, but its
// date_updated is from March (comment webhooks don't touch it), so only
// GitHub's updatedAt names it. #7 hasn't changed since before the clamp.
const rows = [
  { kind: "issue comments", repo: "org/app", number: 3, isPull: false },
  { kind: "reviews", repo: "Org/App", number: 5, isPull: true },
  { kind: "signatures", repo: "org/app", number: 5, isPull: true },
];
const starts = { "issue comments": APRIL, reviews: MAY, "review comments": OCTOBER };
const pulls = {
  "org/app#5": MAY + 30 * DAY,
  "org/app#6": APRIL + 90 * DAY,
  "org/app#7": APRIL - 60 * DAY,
  "org/app#8": APRIL + 5 * DAY,
};
const candidates = [{ repo: "org/app", number: 8 }];

test("the dry run lists what it would do and asks GitHub nothing", async (t) => {
  const out = quiet(t);
  const store = fakeStore({ rows, starts, candidates });
  const github = fakeGithub({ pulls });

  const { ok } = await repairClampedIds({ store, refresh: github, apply: false, state: memoryState() });

  assert.equal(ok, true);
  assert.deepEqual(github.listed, []);
  assert.deepEqual(github.refreshed, []);
  assert.equal(store.deleted, false);
  assert.match(out.join("\n"), /org\/app#3/); // the issue-owned row is named
});

test("the window starts at the newest rows under 2^32, and GitHub's updatedAt picks the pulls", async (t) => {
  quiet(t);
  const store = fakeStore({ rows, starts, candidates });
  const github = fakeGithub({ pulls });

  const { ok } = await repairClampedIds({ store, refresh: github, apply: true, state: memoryState() });

  assert.equal(ok, true);
  // the earliest start of the kinds that hold a clamped row, less a day;
  // review comments hold none, so October doesn't count
  const from = APRIL - DAY;
  assert.deepEqual(store.calls, ["start issue comments", "start reviews", `candidates org/app ${from}`]);
  assert.deepEqual(github.listed, [`org/app ${from}`]);
  // #6's stale date_updated doesn't hide it; #7 is older than the clamp
  assert.deepEqual(github.refreshed.sort(), ["org/app#5", "org/app#6", "org/app#8"]);
  assert.equal(store.deleted, true);
});

test("a clamped row owned by an issue is deleted without a refresh", async (t) => {
  quiet(t);
  const store = fakeStore({ rows: [rows[0]], starts });
  const github = fakeGithub({ pulls: {} });

  const { ok } = await repairClampedIds({ store, refresh: github, apply: true, state: memoryState() });

  assert.equal(ok, true);
  assert.deepEqual(github.refreshed, []);
  assert.equal(store.deleted, true);
});

test("a pull GitHub answers 404 for blocks the delete until --skip-unreachable", async (t) => {
  const out = quiet(t);
  const store = fakeStore({
    rows: [...rows, { kind: "reviews", repo: "org/app", number: 9, isPull: true }],
    starts,
  });
  const github = fakeGithub({ pulls });
  const state = memoryState();

  const first = await repairClampedIds({ store, refresh: github, apply: true, state });

  assert.equal(first.ok, false);
  assert.equal(store.deleted, false);
  assert.match(out.join("\n"), /org\/app#9/);
  assert.match(out.join("\n"), /--skip-unreachable/);

  const second = await repairClampedIds({
    store,
    refresh: github,
    apply: true,
    skipUnreachable: true,
    state,
  });

  assert.equal(second.ok, true);
  assert.equal(store.deleted, true);
});

test("a repo GitHub can't find makes its pulls unreachable without asking for each", async (t) => {
  quiet(t);
  const store = fakeStore({
    rows: [...rows, { kind: "reviews", repo: "org/gone", number: 1, isPull: true }],
    starts,
    candidates: [...candidates, { repo: "org/gone", number: 2 }],
  });
  const github = fakeGithub({ pulls, gone: ["org/gone"] });

  const first = await repairClampedIds({ store, refresh: github, apply: true, state: memoryState() });
  assert.equal(first.ok, false);
  assert.equal(store.deleted, false);
  assert.ok(github.refreshed.every((key) => !key.startsWith("org/gone")));

  const second = await repairClampedIds({
    store,
    refresh: github,
    apply: true,
    skipUnreachable: true,
    state: memoryState(),
  });
  assert.equal(second.ok, true);
  assert.equal(store.deleted, true);
});

test("a failed listing deletes nothing, even with --skip-unreachable", async (t) => {
  quiet(t);
  const store = fakeStore({ rows, starts });
  const github = fakeGithub({ pulls, listFails: ["org/app"] });

  const { ok } = await repairClampedIds({
    store,
    refresh: github,
    apply: true,
    skipUnreachable: true,
    state: memoryState(),
  });

  assert.equal(ok, false);
  assert.equal(store.deleted, false);
});

test("a transient failure deletes nothing, and the rerun refreshes only what's left", async (t) => {
  quiet(t);
  const store = fakeStore({ rows, starts, candidates });
  const github = fakeGithub({ pulls, flaky: ["org/app#6"] });
  const state = memoryState();

  const first = await repairClampedIds({ store, refresh: github, apply: true, state });
  assert.equal(first.ok, false);
  assert.equal(store.deleted, false);
  assert.deepEqual(github.refreshed.sort(), ["org/app#5", "org/app#8"]);

  github.refreshed.length = 0;
  const second = await repairClampedIds({ store, refresh: github, apply: true, state });
  assert.equal(second.ok, true);
  assert.deepEqual(github.refreshed, ["org/app#6"]);
  assert.equal(store.deleted, true);
  assert.equal(state.saved, null); // done, so the next run starts over
});

test("rows with no repo are deleted without a refresh and don't crash the run", async (t) => {
  quiet(t);
  const store = fakeStore({
    rows: [...rows, { kind: "signatures", repo: null, number: 4, isPull: false }],
    starts,
  });
  const github = fakeGithub({ pulls });

  const { ok } = await repairClampedIds({ store, refresh: github, apply: true, state: memoryState() });

  assert.equal(ok, true);
  assert.deepEqual(github.listed, [`org/app ${APRIL - DAY}`]);
  assert.equal(store.deleted, true);
});

// Each kind's ids are their own sequence (issue comments passed 2^32 in
// April, reviews in May), so one kind's start says nothing about another's.
test("a clamped kind with no dated row under 2^32 stops the run and asks for --since", async (t) => {
  const out = quiet(t);
  const store = fakeStore({ rows, starts: { reviews: MAY } });
  const github = fakeGithub({ pulls });

  const { ok } = await repairClampedIds({ store, refresh: github, apply: true, state: memoryState() });

  assert.equal(ok, false);
  assert.deepEqual(github.listed, []);
  assert.equal(store.deleted, false);
  assert.match(out.join("\n"), /issue comments/);
  assert.match(out.join("\n"), /--since/);
});

test("no dated row under 2^32 at all stops the run rather than reading all history", async (t) => {
  const out = quiet(t);
  const store = fakeStore({ rows, starts: {} });
  const github = fakeGithub({ pulls });

  const { ok } = await repairClampedIds({ store, refresh: github, apply: true, state: memoryState() });

  assert.equal(ok, false);
  assert.deepEqual(github.listed, []);
  assert.equal(store.deleted, false);
  assert.match(out.join("\n"), /--since/);

  const since = Date.parse("2026-04-01T00:00:00Z") / 1000;
  const run = await repairClampedIds({
    store,
    refresh: github,
    apply: true,
    since,
    state: memoryState(),
  });
  assert.equal(run.ok, true);
  assert.deepEqual(github.listed, [`org/app ${since}`]);
});

test("strict mode refuses ids instead of clamping them, and the run says so", async (t) => {
  const out = quiet(t);
  const store = fakeStore({ sqlMode: "STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION", starts });
  const github = fakeGithub({ pulls });

  const { ok } = await repairClampedIds({ store, refresh: github, apply: true, state: memoryState() });

  assert.equal(ok, true);
  assert.deepEqual(github.refreshed, []);
  assert.match(out.join("\n"), /strict/i);
  assert.match(out.join("\n"), /refresh-all-pulls/);
});

test("nothing clamped means nothing to do", async (t) => {
  quiet(t);
  const store = fakeStore({ starts });
  const github = fakeGithub({ pulls });

  const { ok } = await repairClampedIds({ store, refresh: github, apply: true, state: memoryState() });

  assert.equal(ok, true);
  assert.deepEqual(github.listed, []);
  assert.equal(store.deleted, false);
});

test("fileState keeps the run's progress in a file and clears it", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "repair-")), "state.json");
  const state = fileState(path);

  assert.equal(await state.load(), null);
  await state.save({ from: 1, done: ["org/app#5"] });
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { from: 1, done: ["org/app#5"] });
  assert.deepEqual(await state.load(), { from: 1, done: ["org/app#5"] });
  await state.clear();
  assert.equal(existsSync(path), false);
  await state.clear(); // clearing twice is fine
});

test("CLAMPED is the largest int unsigned", () => {
  assert.equal(CLAMPED, 2 ** 32 - 1);
});

// The store's SQL against a scratch database, only with a server to make one
// on, e.g. PULLDASHER_TEST_MYSQL=mysql://root@127.0.0.1:3306 (test/github-ids).
const url = process.env.PULLDASHER_TEST_MYSQL;
test(
  "the store finds the owners, the starts and the pulls in SQL, then deletes",
  { skip: url ? false : "set PULLDASHER_TEST_MYSQL to a server for a scratch database" },
  async () => {
    const name = `pulldasher_clamp_test_${process.pid}`;
    const conn = await mysql.createConnection({ uri: url, multipleStatements: true });
    after(async () => {
      await conn.query(`DROP DATABASE IF EXISTS \`${name}\``);
      await conn.end();
    });
    await conn.query(`CREATE DATABASE \`${name}\``);
    await conn.query(`USE \`${name}\``);
    await conn.query(
      readFileSync(new URL("../migrations/schema.sql", import.meta.url), "utf8")
    );
    // the server's sql_mode as MySQL 8 ships it, ONLY_FULL_GROUP_BY included
    await conn.query(
      "SET SESSION sql_mode = 'ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION'"
    );
    const pull = (number, state, updated) => [
      "org/app", number, state, "t", "", "h", "x", "b", "o", updated,
    ];
    await conn.query(
      "INSERT INTO pulls (repo, number, state, title, body, head_branch, head_sha, base_branch, owner, date_updated) VALUES ?",
      [[
        pull(5, "closed", MAY + 30 * DAY),
        pull(6, "closed", APRIL - 30 * DAY), // stale: its comment is newer
        pull(7, "closed", APRIL - 60 * DAY),
        pull(8, "open", APRIL - 90 * DAY),
        pull(10, "closed", null),
      ]]
    );
    await conn.query(
      "INSERT INTO comments (repo, comment_type, comment_id, number, user, date) VALUES ?",
      [[
        ["org/app", "issue", CLAMPED, 3, "u", MAY],
        ["org/app", "issue", 4294967000, 7, "u", APRIL],
        ["org/app", "issue", 4294966000, 7, "u", APRIL - DAY],
        ["org/app", "issue", 4294967100, 7, "u", null],
        ["org/app", "issue", 5000000000, 6, "u", APRIL + 70 * DAY],
        ["org/app", "review", 4294000000, 7, "u", OCTOBER],
      ]]
    );
    await conn.query(
      "INSERT INTO reviews (repo, review_id, number, state, user, date) VALUES ?",
      [[
        ["Org/App", CLAMPED, 5, "APPROVED", "u", MAY + 20 * DAY],
        ["org/app", 4294967000, 7, "APPROVED", "u", MAY],
      ]]
    );
    await conn.query(
      "INSERT INTO pull_signatures (repo, number, user, type, comment_id, userid, date) VALUES ?",
      [[
        ["org/app", 5, "u", "CR", CLAMPED, 1, MAY + 20 * DAY],
        [null, 4, "u", "CR", CLAMPED, 1, null],
        ["org/app", 7, "u", "CR", 1, 1, APRIL - 100 * DAY],
      ]]
    );
    const store = createClampStore({ query: async (q, p) => (await conn.query(q, p))[0] });

    assert.match(await store.sqlMode(), /STRICT_TRANS_TABLES/);
    assert.deepEqual(await store.clampedRows(), [
      { kind: "issue comments", repo: "org/app", number: 3, isPull: false, rows: 1 },
      { kind: "reviews", repo: "Org/App", number: 5, isPull: true, rows: 1 },
      { kind: "signatures", repo: "org/app", number: 5, isPull: true, rows: 1 },
      { kind: "signatures", repo: null, number: 4, isPull: false, rows: 1 },
    ]);
    // the oldest of the newest dated rows under 2^32; a NULL date is passed over
    assert.equal(await store.clampStart("issue comments"), APRIL - DAY);
    assert.equal(await store.clampStart("review comments"), OCTOBER);
    assert.equal(await store.clampStart("reviews"), MAY);
    const found = await store.candidatePulls(["org/app"], APRIL - DAY);
    assert.deepEqual(found.map((p) => p.number).sort((a, b) => a - b), [5, 6, 7, 8]);
    assert.deepEqual(await store.deleteClamped(), [
      { table: "comments", deleted: 1 },
      { table: "reviews", deleted: 1 },
      { table: "pull_signatures", deleted: 2 },
    ]);
    assert.deepEqual(await store.clampedRows(), []);
  }
);
