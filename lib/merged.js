import { DEFAULT_PROJECT_PREFIX, MISC_SLUG, dayStart, projectOf } from '../shared/dist/index.js';

/**
 * The merged-pulls list (GET /merged-data, /api/v1/merged): every merged
 * pull in the DB, newest merge first, searched and filtered in SQL so the
 * list reaches back past what the live board keeps in memory.
 */

export const DEFAULT_PER_PAGE = 50;
export const MAX_PER_PAGE = 200;
/** words a search takes; more is a paste, not a search */
const MAX_WORDS = 8;
/** further than any list goes; an offset MySQL can still read */
const MAX_PAGE = 1_000_000;
const DAY = 86400;

const one = v => (Array.isArray(v) ? v[0] : v);
const text = v => (typeof one(v) === 'string' ? one(v).trim() : '');
/** a comma-separated list, or a repeated param */
const list = v =>
   (Array.isArray(v) ? v : [v])
      .filter(x => typeof x === 'string')
      .flatMap(x => x.split(','))
      .map(x => x.trim())
      .filter(Boolean);

/** text for a LIKE pattern, its own % and _ escaped */
const literal = s => s.replace(/[\\%_]/g, c => `\\${c}`);
/** a LIKE pattern matching `word` anywhere */
const contains = word => `%${literal(word)}%`;

/** an ISO instant with its zone -> epoch secs, else null */
const instant = s => {
   const ms = /^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:\d{2})$/.test(s) ? Date.parse(s) : NaN;
   return Number.isNaN(ms) ? null : Math.floor(ms / 1000);
};

/**
 * A request's query -> the filters, or { error } fit for a 400.
 *
 *   q        words, each found in the title, body, author, repo or a label
 *   repo     owner/repo (or a list): only these
 *   author   login (or a list)
 *   label    a label title (or a list): pulls carrying every one
 *   project  a project slug: pulls whose labels put them in it (projectOf)
 *   since, until  YYYY-MM-DD UTC days the merge falls in, both counted; or
 *            ISO instants (the board sends its reader's own midnights), from
 *            since up to but not counting until
 *   page, per_page  1-based; per_page up to MAX_PER_PAGE
 */
export function parseMergedQuery(query) {
   const words = text(query.q).split(/\s+/).filter(Boolean).slice(0, MAX_WORDS);
   const filters = {
      words,
      repos: list(query.repo),
      authors: list(query.author),
      labels: list(query.label),
      project: text(query.project) || null,
      since: null,
      until: null,
      page: 1,
      perPage: DEFAULT_PER_PAGE,
   };
   for (const [name, key] of [
      ['since', 'since'],
      ['until', 'until'],
   ]) {
      const day = text(query[name]);
      if (!day) continue;
      const start = dayStart(day);
      const at = start == null ? instant(day) : key === 'until' ? start + DAY : start;
      if (at == null) return { error: `${name} must be a YYYY-MM-DD day or an ISO time with its zone` };
      filters[key] = at;
   }
   if (filters.since != null && filters.until != null && filters.since >= filters.until) {
      return { error: 'since must not be after until' };
   }
   for (const [name, key] of [
      ['page', 'page'],
      ['per_page', 'perPage'],
   ]) {
      const raw = text(query[name]);
      if (!raw) continue;
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1) return { error: `${name} must be a whole number from 1` };
      filters[key] = n;
   }
   if (filters.page > MAX_PAGE) return { error: `page must be at most ${MAX_PAGE}` };
   filters.perPage = Math.min(filters.perPage, MAX_PER_PAGE);
   return filters;
}

/**
 * projectOf's rule in SQL: a pull is in the project its label names, unless
 * a label sorting before it names another (misc gives way to any). Labels
 * alone, as each record's `project` and the board's rows go by; a pull that
 * joins a project only by an issue it links isn't found.
 */
function inProject(slug, prefix) {
   const named = `${literal(prefix)}_%`;
   const first = slug === MISC_SLUG ? '' : ' AND o.title COLLATE utf8mb4_bin < l.title';
   return {
      sql:
         'EXISTS (SELECT 1 FROM pull_labels l WHERE l.repo = p.repo AND l.number = p.number ' +
         'AND l.title = ? AND l.title COLLATE utf8mb4_bin LIKE ? AND NOT EXISTS (' +
         'SELECT 1 FROM pull_labels o WHERE o.repo = p.repo AND o.number = p.number ' +
         `AND o.title COLLATE utf8mb4_bin LIKE ? AND o.title COLLATE utf8mb4_bin <> ?${first}))`,
      params: [prefix + slug, named, named, prefix + MISC_SLUG],
   };
}

/**
 * Filters -> the WHERE clause and its params, shared by the page and the
 * count. Every word must match somewhere; a label matches by containing it.
 */
export function mergedWhere(f, prefix = DEFAULT_PROJECT_PREFIX) {
   const where = ['p.date_merged IS NOT NULL'];
   const params = [];
   for (const word of f.words) {
      const like = contains(word);
      where.push(
         '(p.title LIKE ? OR p.body LIKE ? OR p.owner LIKE ? OR p.repo LIKE ? OR EXISTS (' +
            'SELECT 1 FROM pull_labels l WHERE l.repo = p.repo AND l.number = p.number AND l.title LIKE ?))'
      );
      params.push(like, like, like, like, like);
   }
   if (f.repos.length) {
      where.push('p.repo IN (?)');
      params.push(f.repos);
   }
   if (f.authors.length) {
      where.push('p.owner IN (?)');
      params.push(f.authors);
   }
   for (const label of f.labels) {
      where.push(
         'EXISTS (SELECT 1 FROM pull_labels l WHERE l.repo = p.repo AND l.number = p.number AND l.title = ?)'
      );
      params.push(label);
   }
   if (f.project) {
      const project = inProject(f.project, prefix);
      where.push(project.sql);
      params.push(...project.params);
   }
   if (f.since != null) {
      where.push('p.date_merged >= ?');
      params.push(f.since);
   }
   if (f.until != null) {
      where.push('p.date_merged < ?');
      params.push(f.until);
   }
   return { sql: where.join(' AND '), params };
}

/** The page query and the count query for some filters. */
export function mergedQueries(f, prefix) {
   const { sql, params } = mergedWhere(f, prefix);
   return {
      page: {
         sql:
            'SELECT p.repo, p.number, p.title, p.body, p.owner, p.base_branch, p.head_sha, ' +
            'p.date, p.date_merged, p.additions, p.deletions ' +
            `FROM pulls p WHERE ${sql} ` +
            // one direction throughout, so the date_merged index serves it
            'ORDER BY p.date_merged DESC, p.repo DESC, p.number DESC LIMIT ? OFFSET ?',
         params: [...params, f.perPage, (f.page - 1) * f.perPage],
      },
      count: { sql: `SELECT COUNT(*) AS total FROM pulls p WHERE ${sql}`, params },
   };
}

/** The labels on a page's pulls, one query for the lot. */
export function labelsQuery(rows) {
   return {
      sql: 'SELECT repo, number, title FROM pull_labels WHERE (repo, number) IN (?) ORDER BY title',
      params: [rows.map(r => [r.repo, r.number])],
   };
}

const iso = secs => (secs == null ? null : new Date(Number(secs) * 1000).toISOString());

/**
 * A pulls row, its labels and its stage -> the API record. `project` is the
 * slug of the project its labels put it in, or null.
 */
export function toMergedRecord(row, labels, stage, prefix = DEFAULT_PROJECT_PREFIX) {
   return {
      id: `${row.repo}#${row.number}`,
      repo: row.repo,
      number: row.number,
      title: row.title,
      body: row.body ?? '',
      url: `https://github.com/${row.repo}/pull/${row.number}`,
      author: row.owner,
      base: row.base_branch,
      labels,
      project: projectOf(labels.map(title => ({ title })), prefix),
      additions: row.additions ?? null,
      deletions: row.deletions ?? null,
      created_at: iso(row.date),
      merged_at: iso(row.date_merged),
      stage,
   };
}
