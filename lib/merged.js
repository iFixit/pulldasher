import { dayStart } from '../shared/dist/index.js';

/**
 * The merged-pulls list (GET /merged-data, /api/v1/merged): every merged
 * pull in the DB, newest merge first, searched and filtered in SQL so the
 * list reaches back past what the live board keeps in memory.
 */

export const DEFAULT_PER_PAGE = 50;
export const MAX_PER_PAGE = 200;
/** words a search takes; more is a paste, not a search */
const MAX_WORDS = 8;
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

/** a LIKE pattern matching `word` anywhere, its own % and _ escaped */
const contains = word => `%${word.replace(/[\\%_]/g, c => `\\${c}`)}%`;

/**
 * A request's query -> the filters, or { error } fit for a 400.
 *
 *   q        words, each found in the title, body, author, repo or a label
 *   repo     owner/repo (or a list): only these
 *   author   login (or a list)
 *   label    a label title (or a list): pulls carrying every one
 *   project  a project slug: pulls with its label (prefix + slug)
 *   since, until  YYYY-MM-DD UTC days the merge falls in, both counted
 *   page, per_page  1-based; per_page up to MAX_PER_PAGE
 */
export function parseMergedQuery(query, prefix = 'project:') {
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
      const at = dayStart(day);
      if (at == null) return { error: `${name} must be a YYYY-MM-DD day` };
      filters[key] = key === 'until' ? at + DAY : at;
   }
   if (filters.since != null && filters.until != null && filters.since >= filters.until) {
      return { error: 'since must not be after until' };
   }
   for (const [name, key, max] of [
      ['page', 'page', Infinity],
      ['per_page', 'perPage', MAX_PER_PAGE],
   ]) {
      const raw = text(query[name]);
      if (!raw) continue;
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1) return { error: `${name} must be a whole number from 1` };
      filters[key] = Math.min(n, max);
   }
   if (filters.project) filters.labels.push(prefix + filters.project);
   return filters;
}

/**
 * Filters -> the WHERE clause and its params, shared by the page and the
 * count. Every word must match somewhere; a label matches by containing it.
 */
export function mergedWhere(f) {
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
export function mergedQueries(f) {
   const { sql, params } = mergedWhere(f);
   return {
      page: {
         sql:
            'SELECT p.repo, p.number, p.title, p.body, p.owner, p.base_branch, p.head_sha, ' +
            'p.date, p.date_merged, p.additions, p.deletions ' +
            `FROM pulls p WHERE ${sql} ` +
            'ORDER BY p.date_merged DESC, p.repo, p.number DESC LIMIT ? OFFSET ?',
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
 * slug of its first project label, or null.
 */
export function toMergedRecord(row, labels, stage, prefix = 'project:') {
   const project = labels.find(l => l.startsWith(prefix));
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
      project: project ? project.slice(prefix.length) : null,
      additions: row.additions ?? null,
      deletions: row.deletions ?? null,
      created_at: iso(row.date),
      merged_at: iso(row.date_merged),
      stage,
   };
}
