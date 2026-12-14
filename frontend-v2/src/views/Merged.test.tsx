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

async function render() {
   const fetch = vi.fn(async (url: string) => ({
      ok: true,
      json: async () =>
         url.includes('page=2')
            ? { ...PAGE, page: 2, pulls: [pull(1, { stage: null, merged_at: hoursAgo(3) })] }
            : PAGE,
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
      const more = [...host.querySelectorAll('button')].find(b =>
         b.textContent?.startsWith('Show 1 more')
      ) as HTMLButtonElement;
      expect(more).toBeTruthy();
      await act(async () => more.click());
      expect(fetch).toHaveBeenLastCalledWith('/merged-data?page=2');
      expect(host.textContent).toContain('Pull 1');
      expect(host.textContent).toContain('Pull 3');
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
