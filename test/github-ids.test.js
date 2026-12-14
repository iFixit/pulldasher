import { test, mock, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "fs";
import mysql from "mysql2/promise";
import db from "../lib/db.js";
import { MIGRATIONS, missingMigrations } from "../lib/schema-check.js";
import Comment from "../models/comment.js";
import Review from "../models/review.js";
import Signature from "../models/signature.js";
import DBComment from "../models/db_comment.js";
import DBReview from "../models/db_review.js";
import DBSignature from "../models/db_signature.js";

// GitHub's comment and review ids passed 2^32 in 2026. An `int unsigned`
// column clamps them to 4294967295 outside strict mode (the server's mode)
// and refuses them in strict mode, so every one is stored as a bigint.
const PAST_INT = 4300000000;
const BIGINT_COLUMNS = [
  ["comments", "comment_id"],
  ["reviews", "review_id"],
  ["pull_signatures", "comment_id"],
  ["pull_signatures", "userid"],
];

const schema = readFileSync(
  new URL("../migrations/schema.sql", import.meta.url),
  "utf8"
);

function columnType(table, column) {
  const body = schema.match(
    new RegExp("CREATE TABLE IF NOT EXISTS `" + table + "` \\(([^;]*)\\)")
  );
  assert.ok(body, table);
  const line = body[1]
    .split("\n")
    .find((l) => l.trim().startsWith("`" + column + "`"));
  assert.ok(line, `${table}.${column}`);
  return line.trim().split(/\s+/).slice(1, 3).join(" ");
}

test("schema.sql stores every GitHub comment, review and user id as a bigint", () => {
  for (const [table, column] of BIGINT_COLUMNS) {
    assert.equal(
      columnType(table, column),
      "bigint unsigned",
      `${table}.${column}`
    );
  }
});

test("the schema check names each bigint migration while its column is still an int", async () => {
  const widened = MIGRATIONS.filter((m) => m.type === "bigint");
  assert.deepEqual(
    widened.map((m) => `${m.table}.${m.column}`).sort(),
    BIGINT_COLUMNS.map((c) => c.join("."))
      .filter((c) => c !== "pull_signatures.userid") // one statement widens both
      .sort()
  );
  const all = MIGRATIONS.map((m) => ({
    t: m.table,
    c: m.index ? `key:${m.index}` : m.column ?? "id",
    n: m.length ?? null,
    d: m.type ?? null,
  }));
  mock.method(db, "query", async () => all);
  assert.deepEqual(await missingMigrations(), []);
  mock.method(db, "query", async () =>
    all.map((r) =>
      r.t === "reviews" && r.c === "review_id" ? { ...r, d: "int" } : r
    )
  );
  assert.deepEqual(await missingMigrations(), [
    "0044-reviews--bigint-review-id.sql",
  ]);
  mock.restoreAll();
});

test("the models carry an id past 2^32 to the row unchanged", () => {
  const user = { id: PAST_INT, login: "someone" };
  const comment = new Comment({
    id: PAST_INT,
    repo: "owner/repo",
    number: 1,
    user,
    type: "issue",
    created_at: "2026-12-01T00:00:00Z",
  });
  assert.equal(new DBComment(comment).data.comment_id, PAST_INT);
  const review = new Review({
    id: PAST_INT + 1,
    repo: "owner/repo",
    number: 1,
    user,
    state: "APPROVED",
    body: "",
    submitted_at: "2026-12-01T00:00:00Z",
  });
  assert.equal(new DBReview(review).data.review_id, PAST_INT + 1);
  const [sig] = Signature.parseReview(
    {
      id: PAST_INT + 2,
      body: "",
      state: "APPROVED",
      user,
      submitted_at: "2026-12-01T00:00:00Z",
    },
    "owner/repo",
    1
  );
  const row = new DBSignature(sig).data;
  assert.equal(row.comment_id, PAST_INT + 2);
  assert.equal(row.userid, PAST_INT);
});

// The round trip through MySQL runs only with a server to make a scratch
// database on, e.g. PULLDASHER_TEST_MYSQL=mysql://root@127.0.0.1:3306
const url = process.env.PULLDASHER_TEST_MYSQL;
test(
  "saving a comment, review and signature past 2^32 keeps the exact ids, without collisions",
  {
    skip: url
      ? false
      : "set PULLDASHER_TEST_MYSQL to a server for a scratch database",
  },
  async () => {
    const name = `pulldasher_ids_test_${process.pid}`;
    const conn = await mysql.createConnection({
      uri: url,
      multipleStatements: true,
    });
    after(async () => {
      await conn.query(`DROP DATABASE IF EXISTS \`${name}\``);
      await conn.end();
    });
    await conn.query(`CREATE DATABASE \`${name}\``);
    await conn.query(`USE \`${name}\``);
    await conn.query(schema);
    // the server's mode: an overflow is clamped, not refused
    await conn.query("SET SESSION sql_mode = 'NO_ENGINE_SUBSTITUTION'");
    mock.method(db, "query", async (q, p) => (await conn.query(q, p))[0]);

    const user = { id: PAST_INT, login: "someone" };
    const at = "2026-12-01T00:00:00Z";
    const comment = (id) =>
      new Comment({
        id,
        repo: "owner/repo",
        number: 7,
        user,
        type: "issue",
        created_at: at,
      });
    await new DBComment(comment(PAST_INT)).save();
    await new DBComment(comment(PAST_INT + 1)).save();
    await new DBReview(
      new Review({
        id: PAST_INT + 2,
        repo: "owner/repo",
        number: 7,
        user,
        state: "APPROVED",
        body: "",
        submitted_at: at,
      })
    ).save();
    const [sig] = Signature.parseReview(
      { id: PAST_INT + 2, body: "", state: "APPROVED", user, submitted_at: at },
      "owner/repo",
      7
    );
    await new DBSignature(sig).save();
    mock.restoreAll();

    const [comments] = await conn.query(
      "SELECT comment_id FROM comments ORDER BY comment_id"
    );
    assert.deepEqual(
      comments.map((r) => r.comment_id),
      [PAST_INT, PAST_INT + 1]
    );
    const [reviews] = await conn.query("SELECT review_id FROM reviews");
    assert.deepEqual(
      reviews.map((r) => r.review_id),
      [PAST_INT + 2]
    );
    const [sigs] = await conn.query(
      "SELECT comment_id, userid FROM pull_signatures"
    );
    assert.deepEqual(sigs, [{ comment_id: PAST_INT + 2, userid: PAST_INT }]);
  }
);
