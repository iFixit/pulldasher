import { useEffect, useState } from 'react';
import { ago, n, shortRepo } from '../../../shared/format';
import { isDummy } from '../backend/dummy';
import { dateOf, dayOf } from './days';

/**
 * The Merged tab's data: every merged PR from /merged-data (searched,
 * filtered and paged on the server, newest merge first), and where each one
 * stands in its repo's deploy (controllers/merged.js, lib/deploy-stage.js).
 */

/** Where a merged PR stands in its repo's deploy (lib/deploy-stage.js). */
export type DeployStage =
   | 'deployed'
   | 'waiting'
   | 'locked'
   | 'elsewhere'
   // from a repo that deploys with GitHub Actions on push
   | 'deploying'
   | 'failed'
   | 'live'
   | null;

export interface MergedPull {
   id: string;
   repo: string;
   number: number;
   title: string;
   body: string;
   url: string;
   author: string;
   base: string;
   labels: string[];
   project: string | null;
   additions: number | null;
   deletions: number | null;
   created_at: string | null;
   merged_at: string;
   stage: DeployStage;
}

export type DeploySummary =
   | { kind?: 'tag'; tag: string; branch: string; error: string }
   | {
        kind?: 'tag';
        tag: string;
        branch: string;
        error?: undefined;
        locked: boolean;
        deployed_sha: string | null;
        pending_commits: number;
        waiting_pulls: number;
        checked_at: number;
        /** GitHub hasn't given a newer record since checked_at */
        stale?: true;
     }
   | { kind: 'workflows'; branch: string; workflows: string[]; error: string }
   | {
        kind: 'workflows';
        branch: string;
        workflows: string[];
        error?: undefined;
        /** merges whose deploy is queued or running */
        deploying: number;
        /** merges whose deploy failed, with nothing since gone out */
        failed: number;
        checked_at: number;
        stale?: true;
     };

export interface MergedPage {
   total: number;
   page: number;
   per_page: number;
   pulls: MergedPull[];
   deploys: Record<string, DeploySummary>;
   /** every repo with a merge, busiest first (absent from older servers) */
   repos?: string[];
}

/** The repo picker's choices: the server's repos with merges, busiest
 * first, then any the live board knows that it doesn't list. */
export function repoChoices(server: string[] | undefined, board: string[]): string[] {
   return [...new Set([...(server ?? []), ...board])];
}

/** The tab's filters, as the URL holds them. */
export interface MergedNav {
   q: string;
   repo: string;
   author: string;
   label: string;
   project: string;
   since: string;
   until: string;
}

export const DEFAULT_MERGED_NAV: MergedNav = {
   q: '',
   repo: '',
   author: '',
   label: '',
   project: '',
   since: '',
   until: '',
};

/** Each field's URL key: m-prefixed, clear of the board's and Projects' own. */
const KEYS: Record<keyof MergedNav, string> = {
   q: 'mq',
   repo: 'mrepo',
   author: 'mauthor',
   label: 'mlabel',
   project: 'mproject',
   since: 'msince',
   until: 'muntil',
};

const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;

export function readMergedNav(p: URLSearchParams): MergedNav {
   const nav = { ...DEFAULT_MERGED_NAV };
   for (const field of Object.keys(KEYS) as (keyof MergedNav)[]) {
      nav[field] = p.get(KEYS[field]) ?? '';
   }
   if (!DAY_KEY.test(nav.since)) nav.since = '';
   if (!DAY_KEY.test(nav.until)) nav.until = '';
   return nav;
}

export function writeMergedNav(p: URLSearchParams, nav: MergedNav): void {
   for (const field of Object.keys(KEYS) as (keyof MergedNav)[]) {
      if (nav[field]) p.set(KEYS[field], nav[field]);
   }
}

/** The local midnight `days` after a YYYY-MM-DD day, as the instant it is. */
const midnight = (day: string, days = 0): string => {
   const date = dateOf(day);
   date.setDate(date.getDate() + days);
   return date.toISOString();
};

/** The /merged-data query for some filters and a page. The days are asked
 * for by their local midnights, since the headings (mergedDays) are local
 * days too. `before` holds a later page to what had merged by page one. */
export function mergedQuery(nav: MergedNav, page: number, before?: string): string {
   const p = new URLSearchParams();
   for (const field of Object.keys(KEYS) as (keyof MergedNav)[]) {
      if (nav[field].trim()) p.set(field, nav[field].trim());
   }
   if (nav.since) p.set('since', midnight(nav.since));
   if (before) p.set('until', before);
   else if (nav.until) p.set('until', midnight(nav.until, 1));
   p.set('page', String(page));
   return p.toString();
}

/** How long a deploy reads as news: past this a deployed merge shows nothing. */
export const RECENT_DAYS = 14;

export interface StageMark {
   word: string;
   tone: 'ok' | 'slate' | 'bad' | 'ink';
   title: string;
}

/**
 * The word a row shows for its deploy stage, or null for none. Waiting is
 * slate, the board's pending (a merge waiting for the next deploy is
 * normal, not owed), and so is a deploy workflow still running; a recent
 * deploy, or code live as merged, is the calm green confirmation; an old
 * one is no news. A failed deploy is broken, so red, however old. A lock is
 * said once, above the list, not on every row.
 */
export function stageMark(p: MergedPull, now = Date.now() / 1000): StageMark | null {
   switch (p.stage) {
      case 'waiting':
         return { word: 'Waiting to deploy', tone: 'slate', title: 'merged since the last deploy' };
      case 'locked':
         return {
            word: 'Waiting to deploy',
            tone: 'slate',
            title: 'merged since the last deploy; deploys are locked',
         };
      case 'deploying':
         return { word: 'Deploying', tone: 'slate', title: 'its deploy workflow is running' };
      case 'failed':
         return {
            word: 'Deploy failed',
            tone: 'bad',
            title: 'its deploy workflow failed, and no deploy since has gone out',
         };
      case 'deployed':
      case 'live': {
         const merged = Date.parse(p.merged_at) / 1000;
         if (now - merged > RECENT_DAYS * 86400) return null;
         return p.stage === 'live'
            ? {
                 word: 'Live on merge',
                 tone: 'ok',
                 title: 'no deploy workflow ran for it: it runs from the branch as merged',
              }
            : { word: 'Deployed', tone: 'ok', title: 'in the last deploy' };
      }
      case 'elsewhere':
         return {
            word: `Into ${p.base}`,
            tone: 'ink',
            title: `merged into ${p.base}, not the branch that deploys`,
         };
      default:
         return null;
   }
}

export interface DeployLine {
   repo: string;
   text: string;
   locked: boolean;
   error: boolean;
}

/** One line per followed repo: what waits for its next deploy. */
export function deployLine(
   deploys: Record<string, DeploySummary>,
   now = Date.now() / 1000
): DeployLine[] {
   const asOf = (d: { checked_at: number; stale?: true }) =>
      d.stale ? ` as of ${ago(d.checked_at, now)} ago` : '';
   return Object.entries(deploys).map(([repo, d]) =>
      d.error !== undefined
         ? {
              repo: shortRepo(repo),
              text: `deploy status unavailable (${d.error})`,
              locked: false,
              error: true,
           }
         : d.kind === 'workflows'
           ? {
                repo: shortRepo(repo),
                text:
                   ([
                      d.deploying ? `${n(d.deploying, 'PR')} deploying` : '',
                      d.failed ? `${n(d.failed, 'PR')} failed to deploy` : '',
                   ]
                      .filter(Boolean)
                      .join(' · ') || 'no deploy running or failed') + asOf(d),
                locked: false,
                error: false,
             }
           : {
                repo: shortRepo(repo),
                text:
                   (d.waiting_pulls
                      ? `${n(d.waiting_pulls, 'PR')} waiting to deploy`
                      : d.pending_commits
                        ? `${n(d.pending_commits, 'commit')} waiting to deploy`
                        : 'everything merged is deployed') + asOf(d),
                locked: d.locked,
                error: false,
             }
   );
}

export interface MergedDay {
   day: string;
   label: string;
   pulls: MergedPull[];
}

const dayLabel = (day: string, now: number) => {
   const today = dayOf(new Date(now * 1000));
   const yesterday = dayOf(new Date((now - 86400) * 1000));
   if (day === today) return 'Today';
   if (day === yesterday) return 'Yesterday';
   const [y, m, d] = day.split('-').map(Number);
   const date = new Date(y, m - 1, d);
   const thisYear = new Date(now * 1000).getFullYear() === y;
   return date.toLocaleDateString('en-US', {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      ...(thisYear ? {} : { year: 'numeric' }),
   });
};

/** The list in runs of the local day each PR merged, in the list's order. */
export function mergedDays(pulls: MergedPull[], now = Date.now() / 1000): MergedDay[] {
   const days: MergedDay[] = [];
   for (const p of pulls) {
      const day = dayOf(new Date(p.merged_at));
      const last = days[days.length - 1];
      if (last?.day === day) last.pulls.push(p);
      else days.push({ day, label: dayLabel(day, now), pulls: [p] });
   }
   return days;
}

async function fetchPage(nav: MergedNav, page: number, before?: string): Promise<MergedPage | null> {
   if (isDummy()) {
      const { dummyMerged } = await import('../backend/dummyMerged');
      return dummyMerged(nav, page);
   }
   return fetch(`/merged-data?${mergedQuery(nav, page, before)}`)
      .then(r => (r.ok ? (r.json() as Promise<MergedPage>) : null))
      .catch(() => null);
}

export interface MergedState {
   /** undefined while the first page loads; null when it failed */
   data: MergedPage | null | undefined;
   pulls: MergedPull[];
   loadingMore: boolean;
   loadMore: () => void;
   retry: () => void;
}

/**
 * The list for some filters, a page at a time: new filters start over at
 * page one, and loadMore appends the next page, holding the list to what had
 * merged by page one so a merge since can't shift the pages. A reply for
 * filters since changed is dropped.
 */
export function useMerged(nav: MergedNav): MergedState {
   const key = mergedQuery(nav, 1);
   const [state, setState] = useState<{
      key: string;
      data: MergedPage | null | undefined;
      pulls: MergedPull[];
      page: number;
      loadingMore: boolean;
   }>({ key, data: undefined, pulls: [], page: 1, loadingMore: false });
   const [attempt, setAttempt] = useState(0);

   useEffect(() => {
      let live = true;
      setState({ key, data: undefined, pulls: [], page: 1, loadingMore: false });
      void fetchPage(nav, 1).then(data => {
         if (live) setState({ key, data, pulls: data?.pulls ?? [], page: 1, loadingMore: false });
      });
      return () => {
         live = false;
      };
      // the key is the filters, so nav itself needn't be a dependency
   }, [key, attempt]);

   const loadMore = () => {
      if (state.loadingMore || !state.data) return;
      const next = state.page + 1;
      // the list is newest first, to the second; the server doesn't count until
      const newest = state.pulls[0] && Math.floor(Date.parse(state.pulls[0].merged_at) / 1000);
      const before = newest ? new Date((newest + 1) * 1000).toISOString() : undefined;
      setState(s => ({ ...s, loadingMore: true }));
      void fetchPage(nav, next, before).then(data =>
         setState(s =>
            s.key !== key
               ? s
               : data
               ? {
                    ...s,
                    data: { ...data, deploys: { ...s.data?.deploys, ...data.deploys } },
                    // a merge GitHub told us of late can still shift a page
                    pulls: [
                       ...s.pulls,
                       ...data.pulls.filter(p => !s.pulls.some(had => had.id === p.id)),
                    ],
                    page: next,
                    loadingMore: false,
                 }
               : { ...s, loadingMore: false }
         )
      );
   };

   const current = state.key === key ? state : { data: undefined, pulls: [], loadingMore: false };
   return {
      data: current.data,
      pulls: current.pulls,
      loadingMore: current.loadingMore,
      loadMore,
      retry: () => setAttempt(a => a + 1),
   };
}
