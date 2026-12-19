export const CLAMPED = 4294967295;
export const TABLES = [
   ['comments', 'comment_id'],
   ['reviews', 'review_id'],
   ['pull_signatures', 'comment_id'],
];
const MARGIN = 30 * 24 * 3600;

/**
 * The pulls to refresh for the clamped rows: the ones that own a clamped row
 * (each table holds repo and number), plus every pull in those repos updated
 * since 30 days before the earliest clamped row, because a clamped row holds
 * only the last write, so the pulls it overwrote can't be named from it.
 * Any repo in the DB counts, configured or not. Resolves to `null` when
 * nothing is clamped, else `{ from, pulls: [{ repo, number }] }`.
 */
export async function findAffectedPulls(db) {
   let since = null;
   const owners = new Map(); // lowercase repo#number -> { repo, number }
   const repos = new Map(); // lowercase repo -> repo
   for (const [table, column] of TABLES) {
      const rows = await db.query(
         `SELECT \`repo\`, \`number\`, MIN(\`date\`) AS since FROM \`${table}\` WHERE \`${column}\` = ? GROUP BY \`repo\`, \`number\``,
         [CLAMPED]
      );
      console.log('%s: %s pulls own a row with %s = %s', table, rows.length, column, CLAMPED);
      for (const row of rows) {
         owners.set(row.repo.toLowerCase() + '#' + row.number, {
            repo: row.repo,
            number: row.number,
         });
         repos.set(row.repo.toLowerCase(), row.repo);
         if (row.since && (since === null || row.since < since)) since = row.since;
      }
   }
   if (!repos.size) {
      return null;
   }
   const from = since === null ? 0 : since - MARGIN;
   const pulls = new Map(owners);
   const rows = await db.query(
      'SELECT `repo`, `number` FROM pulls WHERE `date_updated` >= ? ORDER BY `repo`, `number`',
      [from]
   );
   for (const row of rows) {
      if (repos.has(row.repo.toLowerCase())) {
         pulls.set(row.repo.toLowerCase() + '#' + row.number, {
            repo: row.repo,
            number: row.number,
         });
      }
   }
   return { from, pulls: [...pulls.values()] };
}

/**
 * Without `apply`, lists the affected pulls. With it, refreshes exactly those
 * pulls over `refresh.numbers` (any repo, GraphQL with REST fallback) and
 * only then deletes the clamped rows, so nothing is deleted that isn't
 * restored. If any pull fails to refresh, nothing is deleted: rerun it.
 * Resolves to `{ ok }`.
 */
export async function repairClampedIds({ db, refresh, apply }) {
   const found = await findAffectedPulls(db);
   if (!found) {
      console.log('Nothing is clamped.');
      return { ok: true };
   }
   const perRepo = new Map();
   found.pulls.forEach(p => perRepo.set(p.repo, (perRepo.get(p.repo) || 0) + 1));
   console.log(
      'Pulls to refresh (owning a clamped row, or updated since %s) in %s repos:',
      new Date(found.from * 1000).toISOString().slice(0, 10),
      perRepo.size
   );
   perRepo.forEach((n, repo) => console.log('  %s: %s', repo, n));
   if (!apply) {
      console.log('Dry run: rerun with --apply to refresh these pulls, then delete the clamped rows.');
      return { ok: true };
   }
   const { failedItems } = await refresh.numbers(found.pulls);
   if (failedItems.length) {
      failedItems.forEach(i => console.error('Failed to refresh %s #%s', i.repo, i.number));
      console.error('Nothing deleted. Rerun with --apply to retry.');
      return { ok: false };
   }
   for (const [table, column] of TABLES) {
      const result = await db.query(`DELETE FROM \`${table}\` WHERE \`${column}\` = ?`, [CLAMPED]);
      console.log('Deleted %s rows from %s.', result.affectedRows, table);
   }
   return { ok: true };
}
