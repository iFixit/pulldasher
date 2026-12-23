import { readFile, rename, rm, writeFile } from 'node:fs/promises';

export const CLAMPED = 4294967295;

const DAY = 24 * 3600;
// GitHub's ids grow with time but not to the second: the window opens a day
// before the newest rows under 2^32.
const SKEW = DAY;
// The start is the oldest of the newest this many rows under 2^32, so one
// late-dated row (a review submitted long after it was started) can't move it.
const NEWEST = 50;

/**
 * What the clamp hit. Issue comments, review comments and reviews each have
 * their own id sequence, which passed 2^32 on its own date (April, October
 * and May 2026), so each has its own start. A signature's comment_id is a
 * comment's or a review's, so signatures have no start of their own.
 */
export const KINDS = [
   { name: 'issue comments', table: 'comments', column: 'comment_id', type: 'issue' },
   { name: 'review comments', table: 'comments', column: 'comment_id', type: 'review' },
   { name: 'reviews', table: 'reviews', column: 'review_id' },
   { name: 'signatures', table: 'pull_signatures', column: 'comment_id', dated: false },
];

/**
 * The SQL the repair runs, over `db` (lib/db.js). The tests fake this.
 */
export function createClampStore(db) {
   const typeIs = (k, alias = '') => (k.type ? ` AND ${alias}\`comment_type\` = '${k.type}'` : '');
   return {
      async sqlMode() {
         const [row] = await db.query('SELECT @@SESSION.sql_mode AS `mode`');
         return (row && row.mode) || '';
      },

      /**
       * The clamped rows, grouped by owner: `{ kind, repo, number, isPull,
       * rows }`, `isPull` false when `pulls` doesn't hold the number (an
       * issue's, or a pull the DB never saved), `repo` null when the row has
       * none.
       */
      async clampedRows() {
         const found = [];
         for (const k of KINDS) {
            const rows = await db.query(
               `SELECT t.\`repo\`, t.\`number\`, p.\`number\` IS NOT NULL AS isPull, COUNT(*) AS n
               FROM \`${k.table}\` t
               LEFT JOIN \`pulls\` p ON p.\`repo\` = t.\`repo\` AND p.\`number\` = t.\`number\`
               WHERE t.\`${k.column}\` = ?${typeIs(k, 't.')}
               GROUP BY t.\`repo\`, t.\`number\`, isPull`,
               [CLAMPED]
            );
            rows.forEach(r =>
               found.push({
                  kind: k.name,
                  repo: r.repo || null,
                  number: r.number,
                  isPull: Boolean(r.isPull),
                  rows: Number(r.n),
               })
            );
         }
         return found;
      },

      /**
       * About when the ids of kind `name` passed 2^32: the oldest date among
       * its newest dated rows under 2^32 (unix seconds), or null when it has
       * none.
       */
      async clampStart(name) {
         const k = KINDS.find(kind => kind.name === name);
         const [row] = await db.query(
            `SELECT MIN(\`date\`) AS start FROM (
               SELECT \`date\` FROM \`${k.table}\`
               WHERE \`${k.column}\` < ? AND \`date\` IS NOT NULL${typeIs(k)}
               ORDER BY \`${k.column}\` DESC LIMIT ${NEWEST}
            ) newest`,
            [CLAMPED]
         );
         return row && row.start != null ? Number(row.start) : null;
      },

      /**
       * The pulls in `repos` the DB says may have lost a row since `from`:
       * open ones, ones updated since, and ones with a comment, review or
       * signature dated since (comment and review webhooks don't move
       * `date_updated`).
       */
      async candidatePulls(repos, from) {
         const touched = table =>
            `SELECT p.\`repo\`, p.\`number\` FROM \`pulls\` p
            JOIN \`${table}\` x ON x.\`repo\` = p.\`repo\` AND x.\`number\` = p.\`number\`
            WHERE p.\`repo\` IN (?) AND x.\`date\` >= ?`;
         return db.query(
            `SELECT \`repo\`, \`number\` FROM \`pulls\`
            WHERE \`repo\` IN (?) AND (\`state\` = 'open' OR \`date_updated\` >= ?)
            UNION ${touched('comments')}
            UNION ${touched('reviews')}
            UNION ${touched('pull_signatures')}`,
            [repos, from, repos, from, repos, from, repos, from]
         );
      },

      /** Delete every clamped row. Resolves to `[{ table, deleted }]`. */
      async deleteClamped() {
         const done = [];
         for (const k of KINDS) {
            if (done.some(d => d.table === k.table)) continue;
            const result = await db.query(
               `DELETE FROM \`${k.table}\` WHERE \`${k.column}\` = ?`,
               [CLAMPED]
            );
            done.push({ table: k.table, deleted: result.affectedRows });
         }
         return done;
      },
   };
}

/**
 * A run's progress in a JSON file, so a rerun skips the pulls an earlier run
 * already refreshed: `{ from, done: ["repo#number", ...] }`.
 */
export function fileState(path) {
   return {
      path,
      async load() {
         try {
            return JSON.parse(await readFile(path, 'utf8'));
         } catch (err) {
            if (err.code === 'ENOENT') return null;
            throw err;
         }
      },
      async save(state) {
         await writeFile(path + '.tmp', JSON.stringify(state));
         await rename(path + '.tmp', path);
      },
      async clear() {
         await rm(path, { force: true });
      },
   };
}

const day = seconds => new Date(seconds * 1000).toISOString().slice(0, 10);
const keyOf = (repo, number) => repo.toLowerCase() + '#' + number;

const STRICT_NOTE = `MySQL's sql_mode here is strict (%s). A strict server refuses an id over 2^32
in an int column instead of clamping it, so if it was strict while the id columns were int,
the comments, reviews and signatures GitHub sent after their ids passed 2^32 were never
saved, and there is nothing clamped to find. Once the bigint migrations are in, run
bin/refresh-all-pulls once to read them back (README.md, "Upgrading").`;

/**
 * Repair what the clamp left. The clamped rows name the repos it hit; every
 * pull in them that may have lost a row is refreshed: the pulls GitHub says
 * changed since the clamp began (its updatedAt moves with every comment and
 * review), the open ones, and the ones the DB holds a dated row for since
 * then. Only then are the clamped rows deleted: each holds only the last
 * comment or review written to it.
 *
 * A clamped row an issue owns (or a pull the DB never saved) is deleted
 * without a refresh of its own, as is one with no repo. A pull or repo GitHub
 * can't find or refuses blocks the delete unless `skipUnreachable`; any other
 * failure blocks it until a rerun succeeds. `state` remembers the pulls
 * refreshed, so a rerun skips them. Without `apply` it asks GitHub nothing
 * and changes nothing. `since` (unix seconds) overrides the start the data
 * gives. Resolves to `{ ok }`.
 */
export async function repairClampedIds({
   store,
   refresh,
   apply = false,
   skipUnreachable = false,
   since = null,
   state,
}) {
   const sqlMode = await store.sqlMode();
   const strict = /STRICT_(TRANS|ALL)_TABLES/.test(sqlMode);
   const rows = await store.clampedRows();
   if (!rows.length) {
      console.log('Nothing is clamped.');
      if (strict) console.error(STRICT_NOTE, sqlMode);
      return { ok: true };
   }
   if (strict) {
      console.log('MySQL is strict now (%s), but these rows were clamped while it was not.', sqlMode);
   }

   const repos = new Map(); // lowercase repo -> repo
   const pulls = new Map(); // lowercase repo#number -> { repo, number }
   const unowned = [];
   const noRepo = [];
   const perKind = new Map();
   for (const row of rows) {
      perKind.set(row.kind, (perKind.get(row.kind) || 0) + row.rows);
      if (!row.repo) {
         noRepo.push(row);
         continue;
      }
      if (!repos.has(row.repo.toLowerCase())) repos.set(row.repo.toLowerCase(), row.repo);
      if (row.isPull) {
         pulls.set(keyOf(row.repo, row.number), { repo: row.repo, number: row.number });
      } else {
         unowned.push(row);
      }
   }
   perKind.forEach((n, kind) => console.log('Clamped %s: %s rows', kind, n));

   let from = since;
   if (repos.size && from == null) {
      const hit = new Set(rows.filter(r => r.repo).map(r => r.kind));
      const hitDated = KINDS.filter(k => k.dated !== false && hit.has(k.name));
      // only signatures: their ids are any kind's, so the earliest start will do
      const kinds = hitDated.length ? hitDated : KINDS.filter(k => k.dated !== false);
      let start = null;
      const missing = [];
      for (const k of kinds) {
         const s = await store.clampStart(k.name);
         console.log(
            '  %s passed 2^32 about %s',
            k.name,
            s == null ? '(no dated row under 2^32)' : day(s)
         );
         if (s == null) missing.push(k.name);
         else if (start === null || s < start) start = s;
      }
      // one kind's start bounds nothing about another's
      if (hitDated.length ? missing.length : start === null) {
         console.error(
            "Can't tell when the clamp began for %s: no dated row under 2^32. Rerun with --since=YYYY-MM-DD (the day those ids passed 2^32, or earlier).",
            missing.join(', ')
         );
         return { ok: false };
      }
      from = start - SKEW;
   }

   if (repos.size) {
      for (const p of await store.candidatePulls([...repos.values()], from)) {
         pulls.set(keyOf(p.repo, p.number), { repo: p.repo, number: p.number });
      }
      const perRepo = new Map();
      pulls.forEach(p => {
         const lower = p.repo.toLowerCase();
         perRepo.set(lower, (perRepo.get(lower) || 0) + 1);
      });
      console.log(
         'Window: since %s%s. Pulls the DB names (owning a clamped row, open, or with a row dated since) in %s repos:',
         day(from),
         since != null ? ' (--since)' : '',
         repos.size
      );
      repos.forEach((repo, lower) => console.log('  %s: %s', repo, perRepo.get(lower) || 0));
   }
   if (unowned.length) {
      console.log(
         'Owned by an issue or a pull the DB never saved, deleted without a refresh of their own:'
      );
      unowned.forEach(r => console.log('  %s#%s (%s, %s rows)', r.repo, r.number, r.kind, r.rows));
   }
   if (noRepo.length) {
      const n = noRepo.reduce((sum, r) => sum + r.rows, 0);
      console.log('With no repo, deleted without a refresh: %s rows', n);
   }
   if (!apply) {
      console.log(
         'Dry run: --apply also asks GitHub for every pull in these repos updated since the window opened, refreshes them all, then deletes the clamped rows.'
      );
      return { ok: true };
   }

   const saved = await state.load();
   const done = new Set(saved && saved.from === from ? saved.done : []);
   if (done.size) {
      console.log(
         'Skipping %s pulls an earlier run refreshed%s.',
         done.size,
         state.path ? ` (${state.path})` : ''
      );
   }

   const unreachableRepos = new Set();
   const listFailed = [];
   for (const [lower, repo] of repos) {
      try {
         const numbers = await refresh.listUpdatedSince(repo, from);
         console.log('%s: GitHub lists %s pulls updated since %s', repo, numbers.length, day(from));
         numbers.forEach(number => {
            if (!pulls.has(keyOf(repo, number))) pulls.set(keyOf(repo, number), { repo, number });
         });
      } catch (err) {
         console.error('Failed to list the pulls in %s: %s', repo, (err && err.message) || err);
         if (err && err.unreachable) unreachableRepos.add(lower);
         else listFailed.push(repo);
      }
   }

   const unreachable = [];
   const toRefresh = [];
   pulls.forEach((p, key) => {
      if (unreachableRepos.has(p.repo.toLowerCase())) unreachable.push(p);
      else if (!done.has(key)) toRefresh.push(p);
   });
   console.log('Refreshing %s pulls.', toRefresh.length);
   const { failedItems } = await refresh.numbers(toRefresh, {
      onBatch: async ({ repo, numbers, failed }) => {
         const bad = new Set(failed.map(f => String(f.number)));
         numbers.forEach(n => bad.has(String(n)) || done.add(keyOf(repo, n)));
         await state.save({ from, done: [...done] });
      },
   });
   unreachable.push(...failedItems.filter(f => f.unreachable));
   const failed = failedItems.filter(f => !f.unreachable);

   if (listFailed.length || failed.length) {
      listFailed.forEach(repo => console.error('Could not list the pulls in %s', repo));
      failed.forEach(f => console.error('Failed to refresh %s#%s', f.repo, f.number));
      console.error(
         'Nothing deleted. Rerun with --apply: the %s pulls refreshed so far are skipped.',
         done.size
      );
      return { ok: false };
   }
   if (unreachable.length) {
      unreachable.forEach(p => console.error("GitHub can't find or refuses %s#%s", p.repo, p.number));
      if (!skipUnreachable) {
         console.error(
            "Nothing deleted: these %s pulls can't be read back. Rerun with --apply --skip-unreachable to delete the clamped rows anyway.",
            unreachable.length
         );
         return { ok: false };
      }
      console.log('Going on without them (--skip-unreachable).');
   }
   for (const { table, deleted } of await store.deleteClamped()) {
      console.log('Deleted %s rows from %s.', deleted, table);
   }
   await state.clear();
   return { ok: true };
}
