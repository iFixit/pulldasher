// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Merged } from './Merged';
import { DEFAULT_MERGED_NAV, type MergedPage, type MergedPull } from '../model/merged';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();

const pull = (number: number, over: Partial<MergedPull>): MergedPull => ({
   id: `iFixit/ifixit#${number}`,
   repo: 'iFixit/ifixit',
   number,
   title: `Pull ${number}`,
   body: '',
   url: `https://github.com/iFixit/ifixit/pull/${number}`,
   author: 'alice',
   base: 'master',
   labels: [],
   project: null,
   additions: 1,
   deletions: 1,
   created_at: hoursAgo(48),
   merged_at: hoursAgo(1),
   stage: null,
   ...over,
});

const PAGE: MergedPage = {
   total: 3,
   page: 1,
   per_page: 2,
   pulls: [
      pull(3, { stage: 'locked', merged_at: hoursAgo(1) }),
      pull(2, { stage: 'deployed', merged_at: hoursAgo(2) }),
   ],
   deploys: {
      'iFixit/ifixit': {
         tag: 'last-deploy',
         branch: 'master',
         locked: true,
         deployed_sha: 'f1bf',
         pending_commits: 2,
         waiting_pulls: 1,
         checked_at: Date.now() / 1000,
      },
   },
};

afterEach(() => vi.unstubAllGlobals());

const PAGE_TWO: MergedPage = {
   ...PAGE,
   page: 2,
   pulls: [pull(1, { stage: null, merged_at: hoursAgo(3) })],
};

async function render(pageTwo = PAGE_TWO) {
   const fetch = vi.fn(async (url: string) => ({
      ok: true,
      json: async () => (url.includes('page=2') ? pageTwo : PAGE),
   }));
   vi.stubGlobal('fetch', fetch);
   const host = document.createElement('div');
   document.body.append(host);
   const root = createRoot(host);
   const setNav = vi.fn();
   await act(async () => {
      root.render(
         <Merged nav={DEFAULT_MERGED_NAV} setNav={setNav} repos={['iFixit/ifixit']} people={['alice']} />
      );
   });
   return { host, root, fetch, setNav };
}

const moreButton = (host: HTMLElement) =>
   [...host.querySelectorAll('button')].find(b => b.textContent?.startsWith('Show 1 more'));

describe('the Merged tab', () => {
   it('asks for page one, newest first, and shows each row’s stage and the lock once', async () => {
      const { host, root, fetch } = await render();
      expect(fetch).toHaveBeenCalledWith('/merged-data?page=1');
      const text = host.textContent ?? '';
      expect(text).toContain('Pull 3');
      expect(text.indexOf('Pull 3')).toBeLessThan(text.indexOf('Pull 2'));
      expect(text).toContain('Waiting to deploy');
      expect(text).toContain('Deployed');
      expect(text).toContain('1 PR waiting to deploy');
      expect(text.match(/Deploys locked/g)).toHaveLength(1);
      act(() => root.unmount());
      host.remove();
   });

   it('appends the next page when asked', async () => {
      const { host, root, fetch } = await render();
      await act(async () => moreButton(host)?.click());
      // held to what had merged by page one, so a merge since can't shift it
      const newest = Math.floor(Date.parse(PAGE.pulls[0].merged_at) / 1000);
      const until = new Date((newest + 1) * 1000).toISOString();
      expect(fetch).toHaveBeenLastCalledWith(
         `/merged-data?${new URLSearchParams({ until, page: '2' })}`
      );
      expect(host.textContent).toContain('Pull 1');
      expect(host.textContent).toContain('Pull 3');
      act(() => root.unmount());
      host.remove();
   });

   it('shows a row once when the next page repeats it, and adds that page’s deploys', async () => {
      const { host, root } = await render({
         ...PAGE_TWO,
         pulls: [PAGE.pulls[1], pull(7, { id: 'iFixit/ops#7', repo: 'iFixit/ops', stage: 'failed' })],
         deploys: {
            'iFixit/ops': {
               kind: 'workflows',
               branch: 'main',
               workflows: ['web-deploy.yml'],
               deploying: 0,
               failed: 1,
               checked_at: Date.now() / 1000,
            },
         },
      });
      await act(async () => moreButton(host)?.click());
      expect([...host.querySelectorAll('a.pd-link')].map(a => a.textContent)).toEqual([
         'Pull 3',
         'Pull 2',
         'Pull 7',
      ]);
      expect(host.textContent).toContain('1 PR waiting to deploy');
      expect(host.textContent).toContain('1 PR failed to deploy');
      act(() => root.unmount());
      host.remove();
   });

   it('stops offering more once a page comes back empty', async () => {
      const { host, root } = await render({ ...PAGE_TWO, pulls: [] });
      await act(async () => moreButton(host)?.click());
      expect(moreButton(host)).toBeUndefined();
      act(() => root.unmount());
      host.remove();
   });

   it('keeps no room at the right for a row with no stage', async () => {
      const { host, root } = await render();
      await act(async () => moreButton(host)?.click());
      const rows = [...host.querySelectorAll('.pd-row')];
      const asides = rows.map(r => r.querySelectorAll('[data-aside]').length);
      // one at the right, one under the title for a phone
      expect(asides).toEqual([2, 2, 0]);
      act(() => root.unmount());
      host.remove();
   });

   it('commits a label filter on Enter, not on each letter', async () => {
      const { host, root, setNav } = await render();
      const input = host.querySelector('input[aria-label="Label"]') as HTMLInputElement;
      // React tracks the value it last set: go through the native setter so it
      // sees a change
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      act(() => {
         setter?.call(input, 'bug');
         input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(setNav).not.toHaveBeenCalled();
      act(() => {
         input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      });
      expect(setNav).toHaveBeenCalledWith({ ...DEFAULT_MERGED_NAV, label: 'bug' });
      act(() => root.unmount());
      host.remove();
   });
});
