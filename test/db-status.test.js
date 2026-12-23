import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "fs";
import mysql from "mysql2/promise";
import db from "../lib/db.js";
import dbManager from "../lib/db-manager.js";
import Pull from "../models/pull.js";
import Status from "../models/status.js";

const job = (n) => `https://github.com/o/r/actions/runs/1/job/${n}`;
const status = (state, target_url, started_at, completed_at = null) =>
  new Status({
    repo: "o/r",
    sha: "abc",
    context: "vitest",
    description: state,
    state,
    target_url,
    started_at,
    completed_at,
  });
const running = status("pending", job(1), "2026-12-20T12:00:00Z");
const passed = status("success", job(1), "2026-12-20T12:00:00Z", "2026-12-20T12:05:00Z");
const rerun = status("pending", job(2), "2026-12-20T12:03:00Z");

// A pull a refresh read, carrying one status.
const pullWith = (read) =>
  Pull.fromGithubApi(
    {
      number: 1,
      state: "open",
      title: "t",
      body: "",
      created_at: "2026-12-20T11:00:00Z",
      updated_at: "2026-12-20T12:00:00Z",
      user: { login: "author" },
      head: { ref: "f", sha: "abc", repo: null },
      base: { ref: "master", repo: { full_name: "o/r" } },
      labels: [],
    },
    [],
    [],
    [],
    [read],
    []
  );

// Runs only with a server to make a scratch database on (see github-ids.test.js).
const url = process.env.PULLDASHER_TEST_MYSQL;
test(
  "a refresh that read a check before it finished doesn't undo the finish",
  {
    skip: url
      ? false
      : "set PULLDASHER_TEST_MYSQL to a server for a scratch database",
  },
  async (t) => {
    const name = `pulldasher_status_test_${process.pid}`;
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
    t.mock.method(db, "query", async (q, p) => (await conn.query(q, p))[0]);
    const stored = async () => {
      const [rows] = await conn.query("SELECT * FROM commit_statuses");
      assert.equal(rows.length, 1);
      return Status.getFromDB(rows[0]).data;
    };
    // Status.getFromDB leaves the repo out
    const finished = { ...passed.data, repo: undefined };
    const restarted = { ...rerun.data, repo: undefined };

    // a refresh writes an unfinished check when nothing is stored
    await dbManager.updateAllPullData(pullWith(running));
    assert.equal((await stored()).state, "pending");

    // the webhook says it passed; a refresh that read it running keeps that
    await dbManager.updateCommitStatus(passed);
    await dbManager.updateAllPullData(pullWith(running));
    assert.deepEqual(await stored(), finished);

    // a re-run is another job, so it goes back to pending, every column with it
    await dbManager.updateAllPullData(pullWith(rerun));
    assert.deepEqual(await stored(), restarted);

    // and a refresh that read a finished check always writes it
    await dbManager.updateAllPullData(pullWith(passed));
    assert.deepEqual(await stored(), finished);

    // a webhook is news, not an older read: it may reopen the same run
    await dbManager.updateCommitStatus(running);
    assert.equal((await stored()).state, "pending");
  }
);
