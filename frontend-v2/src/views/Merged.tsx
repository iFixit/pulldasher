import { useEffect, useMemo, useState } from 'react';
import { n } from '../../../shared/format';
import { StageDot } from '../components/StageDot';
import { ClosedRow, type ClosedPull } from '../components/ClosedRow';
import { commitKeyHandler } from '../components/useCommitOnEnter';
import { EmptyState, LoadFailed, QuietButton, textInputClass } from '../components/bits';
import { eyebrowText, GroupHeader, Rows } from '../components/Lane';
import {
   DEFAULT_MERGED_NAV,
   deployLine,
   mergedDays,
   repoChoices,
   stageMark,
   useMerged,
   type MergedNav,
   type MergedPull,
} from '../model/merged';

/** what ClosedRow reads off a pull, from a merged record */
const asClosed = (p: MergedPull): ClosedPull => ({
   repo: p.repo,
   number: p.number,
   title: p.title,
   body: p.body,
   merged_at: p.merged_at,
   closed_at: p.merged_at,
   updated_at: p.merged_at,
   user: { login: p.author },
});

/**
 * A row's deploy stage: the word, led by a dot whose form says it. Outlined
 * slate is pending (waiting for the next deploy, or deploying), filled green
 * is done (on production, or live as merged), red is a failed deploy, the
 * one stage owed; a merge into another branch is ink with no dot. No stage,
 * no mark: an old deploy, or a repo whose deploy isn't followed.
 */
function Stage({ pull }: { pull: MergedPull }) {
   const mark = stageMark(pull);
   if (!mark) return null;
   const dot = mark.tone === 'ink' ? null : <StageDot tone={mark.tone} />;
   const color = mark.tone === 'bad' ? 'font-medium text-bad' : 'text-ink-3';
   return (
      <span className={`inline-flex items-center justify-end gap-1.5 ${color}`} title={mark.title}>
         {dot}
         {mark.word}
      </span>
   );
}

const dateInput = `${textInputClass} px-2 text-ink-2`;

/** A filter field that asks the server once you're done with it: on Enter,
 * or on leaving the field. Escape puts back what it holds. Exact-match
 * filters would otherwise fetch an empty list for every letter typed. */
function FilterInput({
   value,
   onCommit,
   label,
   width,
   list,
}: {
   value: string;
   onCommit: (value: string) => void;
   label: string;
   width: string;
   list?: string;
}) {
   const [draft, setDraft] = useState(value);
   useEffect(() => setDraft(value), [value]);
   const commit = () => {
      if (draft.trim() !== value) onCommit(draft.trim());
   };
   return (
      <input
         list={list}
         value={draft}
         onChange={e => setDraft(e.target.value)}
         onBlur={commit}
         onKeyDown={commitKeyHandler({ onCommit: commit, onCancel: () => setDraft(value) })}
         placeholder={label}
         aria-label={label}
         className={`${textInputClass} ${width} px-2`}
      />
   );
}

/**
 * The Merged tab: every merged PR, newest merge first, found by words and
 * narrowed by repo, author, label, project and the days it merged, all on
 * the server so the list reaches back years. Where a repo's deploy is
 * followed (config `deploys`), each recent merge says whether it's on
 * production yet, and one line above the list says what waits for the
 * next deploy, and whether deploys are locked (for a repo that deploys
 * from workflows, how many are deploying or failed).
 */
export function Merged({
   nav,
   setNav,
   repos,
   people,
}: {
   nav: MergedNav;
   setNav: (nav: MergedNav) => void;
   /** repos and logins the board knows, offered as picks (the server adds
    * every repo with a merge) */
   repos: string[];
   people: string[];
}) {
   // typing waits a beat before it asks the server
   const [q, setQ] = useState(nav.q);
   useEffect(() => setQ(nav.q), [nav.q]);
   useEffect(() => {
      if (q === nav.q) return;
      const t = setTimeout(() => setNav({ ...nav, q }), 250);
      return () => clearTimeout(t);
   }, [q, nav, setNav]);

   const { data, pulls, loadingMore, loadMore, retry } = useMerged(nav);
   const days = useMemo(() => mergedDays(pulls), [pulls]);
   const lines = data ? deployLine(data.deploys) : [];
   const filtered = Object.entries(nav).some(([k, v]) => k !== 'q' && v);
   const set = (patch: Partial<MergedNav>) => setNav({ ...nav, ...patch });
   // an empty page is the end, whatever the total says
   const left = data?.pulls.length ? data.total - pulls.length : 0;

   return (
      <section className="flex flex-col gap-3">
         <GroupHeader
            title="Merged"
            sub="Newest merge first"
            count={data?.total}
            headerExtra={
               (filtered || nav.q) && (
                  <QuietButton onClick={() => setNav(DEFAULT_MERGED_NAV)}>Clear filters</QuietButton>
               )
            }
         />
         <div className="flex flex-wrap items-center gap-2">
            <input
               type="search"
               value={q}
               onChange={e => setQ(e.target.value)}
               placeholder="Find merged PRs"
               title="Words in the title, description, author, repo or a label"
               aria-label="Find merged PRs"
               className={`${textInputClass} min-w-[260px] flex-1 px-2.5`}
            />
            <select
               value={nav.repo}
               onChange={e => set({ repo: e.target.value })}
               aria-label="Repo"
               className={`${textInputClass} px-2 text-ink-2`}
            >
               <option value="">Every repo</option>
               {repoChoices(data?.repos, nav.repo ? [...repos, nav.repo] : repos).map(r => (
                  <option key={r} value={r}>
                     {r}
                  </option>
               ))}
            </select>
            <FilterInput
               list="merged-people"
               value={nav.author}
               onCommit={author => set({ author })}
               label="Author"
               width="w-36"
            />
            <datalist id="merged-people">
               {people.map(p => (
                  <option key={p} value={p} />
               ))}
            </datalist>
            <FilterInput
               value={nav.label}
               onCommit={label => set({ label })}
               label="Label"
               width="w-28"
            />
            <FilterInput
               value={nav.project}
               onCommit={project => set({ project })}
               label="Project"
               width="w-28"
            />
            <span className="flex items-center gap-1.5 text-xs text-ink-3">
               <label className="flex items-center gap-1.5">
                  Merged from
                  <input
                     type="date"
                     value={nav.since}
                     max={nav.until || undefined}
                     onChange={e => set({ since: e.target.value })}
                     className={dateInput}
                  />
               </label>
               <label className="flex items-center gap-1.5">
                  to
                  <input
                     type="date"
                     value={nav.until}
                     min={nav.since || undefined}
                     onChange={e => set({ until: e.target.value })}
                     className={dateInput}
                  />
               </label>
            </span>
         </div>
         {lines.length > 0 && (
            <p className="m-0 flex flex-wrap gap-x-4 gap-y-1 text-xs text-ink-3">
               {lines.map(l => (
                  <span key={l.repo}>
                     <b className="font-medium text-ink-2">{l.repo}</b> · {l.text}
                     {l.locked && (
                        <>
                           {' '}
                           · <span className="font-medium text-warn">Deploys locked</span>
                        </>
                     )}
                  </span>
               ))}
            </p>
         )}
         {data === undefined && (
            <div className="py-16 text-center text-sm text-ink-3" role="status">
               Loading merged PRs…
            </div>
         )}
         {data === null && <LoadFailed what="merged PRs" onRetry={retry} />}
         {data && pulls.length === 0 && (
            <EmptyState
               variant="search"
               title="No merged PRs match"
               sub="Try fewer words, or clear a filter."
            />
         )}
         {days.map(d => (
            <div key={d.day} className="flex flex-col gap-1.5">
               <h3 className={`m-0 text-ink-3 ${eyebrowText}`}>
                  {d.label} <span className="font-normal tabular-nums">· {d.pulls.length}</span>
               </h3>
               <Rows>
                  {d.pulls.map(p => (
                     <ClosedRow key={p.id} pull={asClosed(p)} aside={<Stage pull={p} />} />
                  ))}
               </Rows>
            </div>
         ))}
         {data && left > 0 && (
            <div className="flex justify-center py-2">
               <QuietButton size="md" onClick={loadMore} disabled={loadingMore}>
                  {loadingMore
                     ? 'Loading…'
                     : `Show ${Math.min(left, data.per_page)} more · ${n(left, 'PR')} left`}
               </QuietButton>
            </div>
         )}
      </section>
   );
}
