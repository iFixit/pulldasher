import { test } from "node:test";
import assert from "node:assert/strict";
import { CLAMPED, repairClampedIds } from "../lib/repair-clamped-ids.js";

/**
 * A fake db over three clamped rows ({ table, repo, number, date }) and the
 * pulls table ({ repo, number, date_updated }). Records the DELETEs.
 */
function fakeDb({ clamped, pulls }) {
  const deletes = [];
  return {
    deletes,
    async query(sql, params) {
      const table = sql.match(/FROM `(\w+)`/)?.[1];
      if (sql.startsWith("DELETE")) {
        deletes.push(table);
        assert.deepEqual(params, [CLAMPED]);
        return { affectedRows: 1 };
      }
      if (table === "pulls" || /FROM pulls/.test(sql)) {
        return pulls
          .filter((p) => p.date_updated >= params[0])
          .map(({ repo, number }) => ({ repo, number }));
      }
      return clamped
        .filter((r) => r.table === table)
        .map(({ repo, number, date }) => ({ repo, number, since: date }));
    },
  };
}

const DAY = 24 * 3600;
const NOW = 1_800_000_000;
const clamped = [
  { table: "comments", repo: "org/unconfigured", number: 5, date: NOW },
  { table: "reviews", repo: "Org/Unconfigured", number: 5, date: NOW + 10 },
];
const pulls = [
  { repo: "org/unconfigured", number: 5, date_updated: NOW - 90 * DAY },
  { repo: "org/unconfigured", number: 6, date_updated: NOW - 10 * DAY },
  { repo: "org/unconfigured", number: 7, date_updated: NOW - 200 * DAY },
  { repo: "org/other", number: 8, date_updated: NOW },
];

test("the dry run lists the pulls, in any repo, and changes nothing", async (t) => {
  t.mock.method(console, "log", () => {});
  const db = fakeDb({ clamped, pulls });
  const numbers = t.mock.fn(async () => ({ failedItems: [] }));

  const { ok } = await repairClampedIds({ db, refresh: { numbers }, apply: false });

  assert.equal(ok, true);
  assert.equal(numbers.mock.callCount(), 0);
  assert.deepEqual(db.deletes, []);
});

test("--apply refreshes the owning pulls and the recent ones in clamped repos, then deletes", async (t) => {
  t.mock.method(console, "log", () => {});
  const db = fakeDb({ clamped, pulls });
  const order = [];
  const refresh = {
    numbers: async (list) => {
      order.push("refresh");
      assert.deepEqual(db.deletes, []);
      assert.deepEqual(
        list.map((p) => `${p.repo.toLowerCase()}#${p.number}`).sort(),
        ["org/unconfigured#5", "org/unconfigured#6"]
      );
      return { failedItems: [] };
    },
  };

  const { ok } = await repairClampedIds({ db, refresh, apply: true });

  assert.equal(ok, true);
  assert.deepEqual(order, ["refresh"]);
  assert.deepEqual(db.deletes, ["comments", "reviews", "pull_signatures"]);
});

test("nothing is deleted when a pull fails to refresh", async (t) => {
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "error", () => {});
  const db = fakeDb({ clamped, pulls });
  const refresh = {
    numbers: async () => ({ failedItems: [{ repo: "org/unconfigured", number: 6 }] }),
  };

  const { ok } = await repairClampedIds({ db, refresh, apply: true });

  assert.equal(ok, false);
  assert.deepEqual(db.deletes, []);
});

test("nothing clamped means nothing to do", async (t) => {
  t.mock.method(console, "log", () => {});
  const db = fakeDb({ clamped: [], pulls });
  const numbers = t.mock.fn();

  const { ok } = await repairClampedIds({ db, refresh: { numbers }, apply: true });

  assert.equal(ok, true);
  assert.equal(numbers.mock.callCount(), 0);
  assert.deepEqual(db.deletes, []);
});
