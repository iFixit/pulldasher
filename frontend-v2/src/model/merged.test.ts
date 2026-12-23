import { describe, expect, it } from 'vitest';
import {
   DEFAULT_MERGED_NAV,
   deployLine,
   mergedQuery,
   mergedDays,
   readMergedNav,
   repoChoices,
   stageMark,
   writeMergedNav,
   type MergedPull,
} from './merged';

const NOW = Date.parse('2026-12-14T20:00:00Z') / 1000;
const DAY = 86400;

const pull = (over: Partial<MergedPull> = {}): MergedPull => ({
   id: 'iFixit/ifixit#1',
   repo: 'iFixit/ifixit',
   number: 1,
   title: 'A pull',
   body: '',
   url: 'https://github.com/iFixit/ifixit/pull/1',
   author: 'alice',
   base: 'master',
   labels: [],
   project: null,
   additions: 1,
   deletions: 1,
   created_at: '2026-12-10T00:00:00Z',
   merged_at: new Date((NOW - 3600) * 1000).toISOString(),
   stage: null,
   ...over,
});

describe('merged nav in the URL', () => {
   it('round-trips every field and omits the defaults', () => {
      const nav = {
         q: 'header search',
         repo: 'iFixit/ifixit',
         author: 'alice',
         label: 'bug',
         project: 'perf',
         since: '2026-12-01',
         until: '2026-12-14',
      };
      const p = new URLSearchParams();
      writeMergedNav(p, nav);
      expect(readMergedNav(new URLSearchParams(p.toString()))).toEqual(nav);

      const empty = new URLSearchParams();
      writeMergedNav(empty, DEFAULT_MERGED_NAV);
      expect(empty.toString()).toBe('');
   });

   it('drops a day that is not one', () => {
      expect(readMergedNav(new URLSearchParams('msince=yesterday')).since).toBe('');
   });

   it('builds the API query with only what is set', () => {
      expect(mergedQuery({ ...DEFAULT_MERGED_NAV, q: 'x', repo: 'a/b' }, 2)).toBe(
         'q=x&repo=a%2Fb&page=2'
      );
      expect(mergedQuery(DEFAULT_MERGED_NAV, 1)).toBe('page=1');
   });
});

describe('stageMark', () => {
   it('says waiting in slate, locked or not', () => {
      expect(stageMark(pull({ stage: 'waiting' }), NOW)).toMatchObject({
         word: 'Waiting to deploy',
         tone: 'slate',
      });
      expect(stageMark(pull({ stage: 'locked' }), NOW)).toMatchObject({
         word: 'Waiting to deploy',
         tone: 'slate',
      });
   });

   it('confirms a recent deploy quietly, and says nothing of an old one', () => {
      expect(stageMark(pull({ stage: 'deployed' }), NOW)).toMatchObject({
         word: 'Deployed',
         tone: 'ok',
      });
      const old = new Date((NOW - 20 * DAY) * 1000).toISOString();
      expect(stageMark(pull({ stage: 'deployed', merged_at: old }), NOW)).toBeNull();
   });

   it('names the branch a pull merged into when it is not the deploy one', () => {
      expect(stageMark(pull({ stage: 'elsewhere', base: 'release' }), NOW)).toMatchObject({
         word: 'Into release',
         tone: 'ink',
      });
   });

   it('shows nothing when the stage is not known', () => {
      expect(stageMark(pull({ stage: null }), NOW)).toBeNull();
   });

   it('says a workflow deploy running in slate, a failed one in red', () => {
      expect(stageMark(pull({ stage: 'deploying' }), NOW)).toMatchObject({
         word: 'Deploying',
         tone: 'slate',
      });
      expect(stageMark(pull({ stage: 'failed' }), NOW)).toMatchObject({
         word: 'Deploy failed',
         tone: 'bad',
      });
      // a failure stays owed however old
      const old = new Date((NOW - 20 * DAY) * 1000).toISOString();
      expect(stageMark(pull({ stage: 'failed', merged_at: old }), NOW)).toMatchObject({
         tone: 'bad',
      });
   });

   it('confirms code that runs from the branch as live, recent only', () => {
      expect(stageMark(pull({ stage: 'live' }), NOW)).toMatchObject({
         word: 'Live on merge',
         tone: 'ok',
      });
      const old = new Date((NOW - 20 * DAY) * 1000).toISOString();
      expect(stageMark(pull({ stage: 'live', merged_at: old }), NOW)).toBeNull();
   });
});

describe('deployLine', () => {
   it('says how many PRs wait in each followed repo, and a lock once', () => {
      expect(
         deployLine({
            'iFixit/ifixit': {
               tag: 'last-deploy',
               branch: 'master',
               locked: true,
               deployed_sha: 'f1bf975a3c1b',
               pending_commits: 4,
               waiting_pulls: 2,
               checked_at: NOW,
            },
         })
      ).toEqual([{ repo: 'ifixit', text: '2 PRs waiting to deploy', locked: true, error: false }]);
   });

   it('says what a workflow repo has deploying and failed', () => {
      const wf = (deploying: number, failed: number) =>
         deployLine({
            'acme/tools': {
               kind: 'workflows',
               branch: 'main',
               workflows: ['web-deploy.yml'],
               deploying,
               failed,
               checked_at: NOW,
            },
         })[0].text;
      expect(wf(2, 1)).toBe('2 PRs deploying · 1 PR failed to deploy');
      expect(wf(1, 0)).toBe('1 PR deploying');
      // a canceled deploy is neither, so this can't say everything is live
      expect(wf(0, 0)).toBe('no deploy running or failed');
   });

   it('counts commits when none of those waiting names a PR', () => {
      const text = (pending_commits: number) =>
         deployLine({
            'a/b': {
               tag: 'last-deploy',
               branch: 'master',
               locked: false,
               deployed_sha: 'f1bf',
               pending_commits,
               waiting_pulls: 0,
               checked_at: NOW,
            },
         })[0].text;
      expect(text(0)).toBe('everything merged is deployed');
      expect(text(1)).toBe('1 commit waiting to deploy');
   });

   it('says how old a stale record is', () => {
      const [line] = deployLine(
         {
            'a/b': {
               tag: 'last-deploy',
               branch: 'master',
               locked: false,
               deployed_sha: 'f1bf',
               pending_commits: 4,
               waiting_pulls: 2,
               checked_at: NOW - 720,
               stale: true,
            },
         },
         NOW
      );
      expect(line.text).toBe('2 PRs waiting to deploy as of 12m ago');
   });

   it('says when a repo’s deploy could not be read', () => {
      expect(
         deployLine({ 'a/b': { tag: 'last-deploy', branch: 'master', error: 'no last-deploy tag' } })
      ).toEqual([
         { repo: 'b', text: 'deploy status unavailable (no last-deploy tag)', locked: false, error: true },
      ]);
   });

   it('is empty with no repo followed', () => {
      expect(deployLine({})).toEqual([]);
   });
});

describe('mergedDays', () => {
   it('groups the list by the day it merged, newest first, in order', () => {
      const at = (iso: string) => pull({ id: iso, merged_at: iso });
      const days = mergedDays(
         [at('2026-12-14T18:00:00'), at('2026-12-14T09:00:00'), at('2026-12-12T10:00:00')],
         NOW
      );
      expect(days.map(d => [d.label, d.pulls.length])).toEqual([
         ['Today', 2],
         ['Sat, Dec 12', 1],
      ]);
   });
});

describe('repoChoices', () => {
   it('offers the server’s repos first, then the board’s others', () => {
      expect(repoChoices(['iFixit/ifixit', 'iFixit/ops'], ['iFixit/pulldasher', 'iFixit/ops'])).toEqual([
         'iFixit/ifixit',
         'iFixit/ops',
         'iFixit/pulldasher',
      ]);
      expect(repoChoices(undefined, ['a/b'])).toEqual(['a/b']);
      // the picked repo rides along with the board's; it's listed once
      expect(repoChoices(['a/b'], ['c/d', 'a/b', 'c/d'])).toEqual(['a/b', 'c/d']);
   });
});
