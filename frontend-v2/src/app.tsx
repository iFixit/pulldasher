import {
   lazy,
   Suspense,
   useCallback,
   useDeferredValue,
   useEffect,
   useMemo,
   useRef,
   useState,
   type ReactNode,
} from 'react';
import { ago, closedEpoch, n, pullKey, shortRepo } from '../../shared/format';
import type { ActionStateKey } from './model/actions';
import { actionState, askedOf } from './model/actions';
import {
   DEFAULT_GROUP,
   DEFAULT_RANGE,
   DEFAULT_SORT,
   LENS_LABELS,
   groupParam,
   ORIGIN_KEYS,
   viewChanged,
   weekParam,
   windowParam,
   ZOOM_KEY,
   type Lens,
} from './lens';
import type { DerivedPull } from '../../shared/model/status';
import { matchesWeightFilter } from '../../shared/model/status';
import { buildParentLookup } from './model/stack';
import { shipRelevance, shippedToast } from './model/shipped';
import { notificationStale } from './model/notificationRelevance';
import type { Toast } from './model/toast';
import { isSnoozed, refreshAllText, usePulldasher } from './store';
import { primeScope, useScope } from './prefs';
import { useBoardHotkeys, useHeaderHeightVar } from './hooks';
import { ageRotDays, getSettings, type Settings as SettingsShape, useSettings } from './settings';
import { useNotifications } from './notifications';
import { ToastStack, useToasts } from './toasts';
import { requestNames, useNames } from './model/names';
import { CRYO_KEY, isBotLogin, personHidden, repoHidden } from '../../shared/model/visibility';
import { CornerBadge, QuietButton, textInputClass } from './components/bits';
import { foldDomId, openFold } from './components/Lane';
import { Legend } from './components/Legend';
import { LensMenu } from './components/LensMenu';
import { Logo } from './components/Logo';
import { Wordmark } from './components/Wordmark';
import { NotificationPanel } from './components/NotificationPanel';
import { RepoFilter } from './components/filters/RepoFilter';
import { PeopleFilter } from './components/filters/PeopleFilter';
import { WeightFilter } from './components/filters/WeightFilter';
import { StateFilter } from './components/filters/StateFilter';
import { HiddenPanel } from './components/filters/HiddenPanel';
import { hasActiveFilters } from './components/filters/shared';
import {
   applySavedFilter,
   describeHash,
   matchesView,
   useAllSavedFilters,
} from './model/savedFilters';
import { SavedFiltersInput, SavedFiltersMenu } from './components/SavedFiltersPanel';
import type { RowOptions } from './components/Row';
import { pullStanding, useProjectStanding } from './model/standing';
import { Review } from './views/Review';
import { Team } from './views/Team';
import { Classic } from './views/Classic';
import { Ci } from './views/Ci';
import { Stats } from './views/Stats';
import type { ProjectsNav } from './views/Projects';
import { Search } from './views/Search';
import { readMergedNav, writeMergedNav, type MergedNav } from './model/merged';
import { Settings } from './components/Settings';
import { FinishLine } from './components/FinishLine';

export type { Lens };

// The Projects tab is for whoever plans the work; reviewers never open it, so
// its code (and the chart and calendar chunks under it) loads only on demand.
// Merged reads its own list from the server, a tab few open each visit
const Merged = lazy(() => import('./views/Merged').then(m => ({ default: m.Merged })));
const Projects = lazy(() => import('./views/Projects').then(m => ({ default: m.Projects })));
// My work lists your projects in the Projects tab's own words, so it carries
// the projects model; it loads on its own too (fetched once the board is up,
// so the tab never waits on it), keeping that model out of the review
// board's bundle.
const loadMyWork = () => import('./views/MyWork').then(m => ({ default: m.MyWork }));
const MyWork = lazy(loadMyWork);

const LENSES: Lens[] = ['review', 'mine', 'team', 'projects', 'classic', 'ci', 'merged', 'stats'];

/** every actionState bucket, for validating the `state=` hash param against */
const ACTION_STATE_KEYS: ActionStateKey[] = [
   'restamp',
   'review',
   'qa',
   'mine',
   'blocked',
   'waiting',
];

/**
 * The whole view lives in the hash — lens, drill-downs, query, scope,
 * toggles — so any board is pasteable and a bookmark is a saved view
 * (v1's superpower, restored). Defaults are omitted, so a plain /v2/ URL
 * stays plain.
 */
interface HashState {
   lens: Lens;
   q: string;
   repos: string[];
   authors: string[];
   /** logins scoped OUT (the team chips' "excluding" state) */
   notAuthors: string[];
   /** review-effort classes to narrow to: 'xs'..'xl' or 'unknown' */
   weight: string[];
   /** actionState buckets to narrow to (model/actions.ts) */
   state: ActionStateKey[];
   /** master reveal: show every off-by-default PR */
   hidden: boolean;
   /** individually revealed hidden groups: repo names and the cryo sentinel */
   reveal: string[];
   /** session override of the drafts default (null = use the durable default) */
   drafts: 'mine' | 'all' | null;
   /** the Projects tab's own state: the view, an open project page, the
    * date range, and the list's and roadmap's controls */
   projects: ProjectsNav;
   /** the Merged tab's search and filters */
   merged: MergedNav;
}

/**
 * The lens a bare hash (no `lens=` param) resolves to — the single source of
 * truth both readHash's fallback and buildHash's omission rule must agree on.
 * buildHash used to compare against a hardcoded 'review' while this fallback
 * tracked the user's configured default: with any other default, clicking
 * Review wrote a lens-less hash, the hashchange listener re-read it via this
 * same fallback, and the board snapped back to the configured default.
 */
function defaultLensFallback(): Lens {
   const preferred = getSettings().defaultLens as Lens;
   return LENSES.includes(preferred) ? preferred : ('review' as Lens);
}

function readHash(): HashState {
   const p = new URLSearchParams(location.hash.slice(1));
   const lens = p.get('lens') as Lens | null;
   // a bare URL (no lens param) opens the user's configured default view
   const fallback = defaultLensFallback();
   return {
      lens: lens && LENSES.includes(lens) ? lens : fallback,
      q: p.get('q') ?? '',
      repos: p.get('repos')?.split(',').filter(Boolean) ?? [],
      authors: p.get('authors')?.split(',').filter(Boolean) ?? [],
      notAuthors: p.get('xauthors')?.split(',').filter(Boolean) ?? [],
      weight: p.get('weight')?.split(',').filter(Boolean) ?? [],
      state: (p.get('state')?.split(',').filter(Boolean) ?? []).filter((s): s is ActionStateKey =>
         ACTION_STATE_KEYS.includes(s as ActionStateKey)
      ),
      hidden: p.get('hidden') === '1',
      reveal: p.get('show')?.split(',').filter(Boolean) ?? [],
      drafts: p.get('drafts') === 'all' ? 'all' : p.get('drafts') === 'mine' ? 'mine' : null,
      projects: {
         view:
            (['decide', 'roadmap', 'people', 'retro'] as const).find(v => v === p.get('view')) ??
            'overview',
         project: p.get('project') || null,
         initiative: p.get('initiative') || null,
         within: p.get('within') || null,
         range: p.get('range') || DEFAULT_RANGE,
         status: p.get('status') || 'live',
         group: groupParam(p.get('group')),
         sort: p.get('sort') || DEFAULT_SORT,
         find: p.get('find') ?? '',
         scale: p.get('scale') === 'month' ? 'month' : p.get('scale') === 'now' ? 'now' : 'quarter',
         item: Number(p.get('item')) || null,
         // not `show`, which the board already uses for revealed hidden groups
         show:
            p.get('unplanned') === 'hide'
               ? 'plan'
               : p.get('unplanned') === 'only'
               ? 'unplanned'
               : 'all',
         week: weekParam(p.get('week')),
         zoom: ZOOM_KEY.test(p.get('zoom') ?? '') ? p.get('zoom') : null,
         // a span past five years is cut to it, and the hash says so
         window: windowParam(p.get('window')),
         team: p.get('team') || null,
         origin: ORIGIN_KEYS.find(o => o === p.get('origin')) ?? null,
         by:
            (['initiative', 'origin', 'author', 'repo'] as const).find(b => b === p.get('by')) ??
            'team',
         kind: (['writing', 'reviewing'] as const).find(k => k === p.get('kind')) ?? 'all',
         who: p.get('who') || null,
         only: p.get('only') || null,
         psort: p.get('psort') ?? '',
      },
      merged: readMergedNav(p),
   };
}

function buildHash(s: HashState): string {
   const p = new URLSearchParams();
   if (s.lens !== defaultLensFallback()) p.set('lens', s.lens);
   if (s.q) p.set('q', s.q);
   if (s.repos.length) p.set('repos', s.repos.join(','));
   if (s.authors.length) p.set('authors', s.authors.join(','));
   if (s.notAuthors.length) p.set('xauthors', s.notAuthors.join(','));
   if (s.weight.length) p.set('weight', s.weight.join(','));
   if (s.state.length) p.set('state', s.state.join(','));
   if (s.hidden) p.set('hidden', '1');
   if (s.reveal.length) p.set('show', s.reveal.join(','));
   if (s.drafts) p.set('drafts', s.drafts);
   if (s.projects.view !== 'overview') p.set('view', s.projects.view);
   if (s.projects.project) p.set('project', s.projects.project);
   if (s.projects.initiative) p.set('initiative', s.projects.initiative);
   if (s.projects.within) p.set('within', s.projects.within);
   if (s.projects.range !== DEFAULT_RANGE) p.set('range', s.projects.range);
   if (s.projects.status !== 'live') p.set('status', s.projects.status);
   if (s.projects.group !== DEFAULT_GROUP) p.set('group', s.projects.group);
   if (s.projects.sort !== DEFAULT_SORT) p.set('sort', s.projects.sort);
   if (s.projects.find) p.set('find', s.projects.find);
   if (s.projects.scale !== 'quarter') p.set('scale', s.projects.scale);
   if (s.projects.item) p.set('item', String(s.projects.item));
   if (s.projects.show !== 'all') p.set('unplanned', s.projects.show === 'plan' ? 'hide' : 'only');
   if (s.projects.week) p.set('week', s.projects.week);
   if (s.projects.zoom) p.set('zoom', s.projects.zoom);
   if (s.projects.window) p.set('window', s.projects.window);
   if (s.projects.team) p.set('team', s.projects.team);
   if (s.projects.origin) p.set('origin', s.projects.origin);
   if (s.projects.by !== 'team') p.set('by', s.projects.by);
   if (s.projects.kind !== 'all') p.set('kind', s.projects.kind);
   if (s.projects.who) p.set('who', s.projects.who);
   if (s.projects.only) p.set('only', s.projects.only);
   if (s.projects.psort) p.set('psort', s.projects.psort);
   writeMergedNav(p, s.merged);
   return p.toString();
}

// A shared link's scope applies for the session without touching the
// visitor's saved scope; their own edits still persist as usual.
const urlState = readHash();
if (urlState.repos.length || urlState.authors.length || urlState.notAuthors.length) {
   primeScope({
      repos: urlState.repos,
      authors: urlState.authors,
      notAuthors: urlState.notAuthors,
   });
}

/** Full-width notice under the header: bad = red alert, warn = amber, brand = informational. */
function Banner({
   tone,
   onClick,
   ariaLabel,
   children,
}: {
   tone: 'bad' | 'warn' | 'brand';
   /** present only when the banner has somewhere useful to send the click —
    * renders it as a real button instead of a static strip */
   onClick?: () => void;
   ariaLabel?: string;
   children: ReactNode;
}) {
   const inner: Record<typeof tone, string> = {
      bad: 'border-bad bg-surface text-bad',
      warn: 'border-warn bg-surface',
      brand: 'notice-inner border-brand bg-brand-50 text-brand-700',
   };
   const surface = `flex w-full items-center gap-2 rounded-lg border px-3 py-[7px] text-left ${
      inner[tone]
   } ${onClick ? 'pressable hover:bg-brand-100' : ''}`;
   return (
      <div className="mx-auto mt-3 max-w-[1240px] px-5 text-[13px]">
         {onClick ? (
            <button type="button" onClick={onClick} aria-label={ariaLabel} className={surface}>
               {children}
            </button>
         ) : (
            <div className={surface} role={tone === 'brand' ? undefined : 'alert'}>
               {children}
            </div>
         )}
      </div>
   );
}

/**
 * The hidden-repo/hidden-person check boardHidden (open DerivedPulls) and
 * scopedClosed (closed PullData, below) both need — same two rules, just a
 * different shape of pull to read them off. Takes primitives rather than
 * either pull type so the two call sites can each do their own field access
 * (DerivedPull nests repo/login under `.data`; PullData doesn't) and their
 * own bot check (isBot(p) vs isBotLogin(login, extraBots)) before calling in.
 * Cryo and the drafts rule are NOT here: scopedClosed has no cryo/draft state
 * of its own to hide by, so only boardHidden layers those on top of this.
 */
function isHiddenFor(
   pull: { login: string; repo: string; isBot: boolean },
   settings: Pick<SettingsShape, 'repoPrefs' | 'hiddenPeople'>,
   me: string,
   revealedRepo: (repo: string) => boolean,
   revealedAuthor: (login: string) => boolean
): boolean {
   const hiddenRepo = repoHidden(pull.repo, settings.repoPrefs) && !revealedRepo(pull.repo);
   const hiddenPerson =
      pull.login !== me &&
      !pull.isBot &&
      personHidden(pull.login, settings.hiddenPeople) &&
      !revealedAuthor(pull.login);
   return hiddenRepo || hiddenPerson;
}

export function App() {
   const {
      pulls,
      extraBots,
      closed,
      me,
      connection,
      initialized,
      updated,
      authFailed,
      lastPayloadAt,
      lastSeen,
      refreshProgress,
      snoozed,
      projectLabelPrefix,
   } = usePulldasher();
   // Publish the widest CR/QA required counts on the board so every row's pip
   // slot pads to them (styles.css .pd-pip-slot-*) and the marks line up in a
   // column. Over ALL open pulls, not the filtered view: simpler, and the
   // column just tracks what's open (a PR bumped to cr_req 3 widens every slot
   // until it merges). Floor of 1 so a slot always holds at least one mark.
   const maxCrReq = useMemo(
      () => pulls.reduce((m, p) => Math.max(m, Number(p.data.status.cr_req) || 0), 1),
      [pulls]
   );
   const maxQaReq = useMemo(
      () => pulls.reduce((m, p) => Math.max(m, Number(p.data.status.qa_req) || 0), 1),
      [pulls]
   );
   useEffect(() => {
      const root = document.documentElement.style;
      root.setProperty('--cr-slots', String(maxCrReq));
      root.setProperty('--qa-slots', String(maxQaReq));
   }, [maxCrReq, maxQaReq]);
   // resolve every author on the board to a human display name (batched,
   // cached — model/names.ts): the person hover-cards, the people pickers,
   // and name-aware search all read from this one map
   const names = useNames();
   const [scope, setScope] = useScope();
   const [lens, setLens] = useState<Lens>(() => readHash().lens);
   const [query, setQuery] = useState(() => urlState.q);
   // free text is find, not filter: any query switches the board to the Search
   // lens (global, over open + closed), so the header box stops narrowing the
   // current lens and starts finding across the whole board.
   //
   // The heavy part of a search is rendering the matched rows, and the first
   // keystroke MOUNTS the Search view. useDeferredValue gives no deferral on a
   // mount, so deferring inside Search left that first render synchronous, and a
   // broad query (say "a") blocked the main thread ~350ms on the dummy board,
   // more at prod scale, freezing the keystroke itself. Deferring the query HERE
   // makes the view swap and its render a low-priority, time-sliced pass: the
   // box updates urgently off `query`, the board keeps showing the current lens
   // until the deferred render is ready, and React can interrupt a stale broad
   // render when you keep typing. `stale` dims the results while it catches up.
   const deferredQuery = useDeferredValue(query);
   const searching = deferredQuery.trim().length > 0;
   const searchStale = query !== deferredQuery;
   // narrows the board to one or more review-effort classes ('xs'..'xl',
   // 'unknown'); empty = no filter
   const [weightSel, setWeightSel] = useState<string[]>(() => urlState.weight);
   // narrows the board to one or more actionState buckets; empty = no filter
   const [stateSel, setStateSel] = useState<ActionStateKey[]>(() => urlState.state);
   // "hidden" is two off-by-default groups (Cryogenic-Storage PRs, quiet
   // repos). showAll reveals both; reveal names individual groups to show.
   const [showAll, setShowAll] = useState(() => urlState.hidden);
   const [reveal, setReveal] = useState<string[]>(() => urlState.reveal);
   const toggleReveal = useCallback(
      (key: string) =>
         setReveal(cur => (cur.includes(key) ? cur.filter(k => k !== key) : [...cur, key])),
      []
   );
   // drafts is a session override of the durable default; null-in-URL uses it
   const [draftsMode, setDraftsMode] = useState<'mine' | 'all'>(
      () => urlState.drafts ?? getSettings().draftsMode
   );
   const [projectsNav, setProjectsNav] = useState<ProjectsNav>(() => urlState.projects);
   const [mergedNav, setMergedNav] = useState<MergedNav>(() => urlState.merged);
   // the Merged tab's picks: every repo and person the live board knows
   const mergedRepos = useMemo(
      () => [...new Set([...pulls.map(p => p.data.repo), ...closed.map(p => p.repo)])].sort(),
      [pulls, closed]
   );
   const mergedPeople = useMemo(
      () =>
         [
            ...new Set([...pulls.map(p => p.data.user.login), ...closed.map(p => p.user.login)]),
         ].sort((a, b) => a.localeCompare(b)),
      [pulls, closed]
   );
   // a click that narrows by find (a lead, a team cell) wants its own history
   // entry even though find itself isn't tracked below (typing must keep
   // replacing) — recorded here, spent once by the history effect
   const pushRequested = useRef(false);
   const navigateProjects = useCallback(
      (patch: Partial<ProjectsNav>, opts?: { push?: boolean }) => {
         if (opts?.push) pushRequested.current = true;
         setProjectsNav(cur => ({ ...cur, ...patch }));
      },
      []
   );
   // login-level twin of isBot, for row-level consumers (the avatar's square
   // bot tile) that hold a login rather than a DerivedPull
   const isBotAuthor = useCallback((login: string) => isBotLogin(login, extraBots), [extraBots]);
   const isBot = useCallback((p: DerivedPull) => isBotAuthor(p.data.user.login), [isBotAuthor]);
   // theme, density, default view, age colors, glance guard — all live in
   // settings now (the cog panel), persisted per-browser
   const settings = useSettings();
   // a stable primitive (not a fresh array/object each render) so adding it to
   // the requestNames effect's deps below re-runs the effect when a teammate
   // or hidden person is added, without looping on unrelated settings writes
   const settingsLogins = useMemo(
      () => [...settings.teams.flatMap(t => t.members), ...settings.hiddenPeople].join(','),
      [settings.teams, settings.hiddenPeople]
   );
   useEffect(() => {
      requestNames([
         ...pulls.map(p => p.data.user.login),
         ...closed.map(p => p.user.login),
         ...settingsLogins.split(',').filter(Boolean),
      ]);
   }, [pulls, closed, settingsLogins]);
   const [systemDark, setSystemDark] = useState(
      () => matchMedia('(prefers-color-scheme: dark)').matches
   );
   const dark = settings.theme === 'dark' || (settings.theme === 'system' && systemDark);
   const searchRef = useRef<HTMLInputElement>(null);
   // My work's code, fetched once the board is up so the tab opens at once
   useEffect(() => {
      if (initialized) void loadMyWork();
   }, [initialized]);

   // The whole session view as one object — what buildHash writes to the URL
   // AND what "Save current filter…" would capture right now must never
   // disagree, so both the write-effect below and currentHash (further down)
   // read this one computed value instead of each re-building the same 10
   // fields.
   const hashState: HashState = useMemo(
      () => ({
         lens,
         q: query,
         repos: scope.repos,
         authors: scope.authors,
         notAuthors: scope.notAuthors,
         weight: weightSel,
         state: stateSel,
         hidden: showAll,
         reveal,
         drafts: draftsMode !== settings.draftsMode ? draftsMode : null,
         projects: projectsNav,
         merged: mergedNav,
      }),
      [
         lens,
         query,
         scope,
         weightSel,
         stateSel,
         showAll,
         reveal,
         draftsMode,
         settings.draftsMode,
         projectsNav,
         mergedNav,
      ]
   );
   // View changes (lens switches, opening or leaving a project page, and
   // picks that land somewhere new — a tile, a chart bar, a Decide team, a
   // picked week) earn a history entry so the back button navigates between
   // boards; filter tweaks and typing replace in place so a query doesn't
   // bury history under keystrokes.
   const view = {
      lens,
      project: projectsNav.project,
      initiative: projectsNav.initiative,
      within: projectsNav.within,
      projectsView: projectsNav.view,
      // zooming the roadmap in or out is a view change too, so Back undoes it
      zoom: projectsNav.zoom,
      // and so is moving its window
      window: projectsNav.window,
      only: projectsNav.only,
      team: projectsNav.team,
      week: projectsNav.week,
      origin: projectsNav.origin,
      item: projectsNav.item,
      // Look back's person and split picks
      who: projectsNav.who,
      by: projectsNav.by,
   };
   const prevView = useRef(view);
   useEffect(() => {
      // spent even when the hash already says so (after Back, or a hash
      // link), so the next change compares with what's on screen and a
      // click that changed nothing doesn't push the next keystroke
      const prev = prevView.current;
      prevView.current = view;
      const asked = pushRequested.current;
      pushRequested.current = false;
      const next = buildHash(hashState);
      if (next === location.hash.slice(1)) return;
      if (viewChanged(prev, view) || asked) {
         // a project's or an initiative's page, or another Projects view,
         // opens at its top; Back returns to the old one where it was left
         if (
            prev.project !== view.project ||
            prev.initiative !== view.initiative ||
            prev.projectsView !== view.projectsView
         ) {
            window.scrollTo(0, 0);
         }
         if (next) {
            // fires hashchange; the listener below re-reads idempotently
            location.hash = next;
         } else {
            // same empty-hash fallback as the branch below: assigning
            // location.hash = '' renders as a stray trailing '#'. pushState
            // (not replaceState) keeps the history entry a lens change earns.
            history.pushState(null, '', location.pathname + location.search);
         }
      } else {
         history.replaceState(null, '', next ? `#${next}` : location.pathname + location.search);
      }
      // buildHash's omission rule reads settings.defaultLens too (via
      // defaultLensFallback) even though it's not one of hashState's own
      // fields, so it stays a separate dependency here. `view` is built from
      // hashState's own fields, so hashState covers it.
   }, [hashState, lens, settings.defaultLens]);
   useEffect(() => {
      const onHash = () => {
         const h = readHash();
         setLens(h.lens);
         setQuery(h.q);
         setWeightSel(h.weight);
         setStateSel(h.state);
         setShowAll(h.hidden);
         setReveal(h.reveal);
         setDraftsMode(h.drafts ?? getSettings().draftsMode);
         setProjectsNav(h.projects);
         setMergedNav(h.merged);
         // the hash is the whole view, scope included: applying a saved
         // search (or walking history) must land its repos/authors too.
         // Primed, not persisted — same rule as opening a shared link.
         primeScope({ repos: h.repos, authors: h.authors, notAuthors: h.notAuthors });
      };
      window.addEventListener('hashchange', onHash);
      return () => window.removeEventListener('hashchange', onHash);
   }, []);
   // the entrance settle runs once per visit, not on every tab switch
   const [entrance, setEntrance] = useState(true);
   useEffect(() => {
      const t = setTimeout(() => setEntrance(false), 700);
      return () => clearTimeout(t);
   }, []);
   // lane/section headers stick just below the app header; see hooks.ts's
   // useHeaderHeightVar for why (its height varies with the toolbar wrap, and
   // getBoundingClientRect over offsetHeight avoids a hairline gap at
   // non-100% zoom).
   const headerRef = useRef<HTMLElement>(null);
   useHeaderHeightVar(headerRef);
   useEffect(() => {
      document.documentElement.classList.toggle('dark', dark);
   }, [dark]);
   useEffect(() => {
      document.documentElement.dataset.density = settings.density;
   }, [settings.density]);
   // follow the OS live (only visible while theme is 'system')
   useEffect(() => {
      const mq = matchMedia('(prefers-color-scheme: dark)');
      const follow = () => setSystemDark(mq.matches);
      mq.addEventListener('change', follow);
      return () => mq.removeEventListener('change', follow);
   }, []);
   // the board's j/k/c/"/" shortcuts — see hooks.ts's useBoardHotkeys
   useBoardHotkeys(searchRef);

   // scope/query applied, but NOT the changed-only toggle: the changed count
   // must describe the pool the toggle would narrow, or the banner promises
   // rows the click doesn't deliver
   // repos named in the query (repo:x) reveal a hidden repo for this session —
   // an explicit filter is an explicit "I want it now"
   const queryRepos = useMemo(
      () => (query ? [...query.matchAll(/repo:(\S+)/gi)].map(m => m[1].toLowerCase()) : []),
      [query]
   );
   const revealedRepo = useCallback(
      (repo: string) =>
         reveal.includes(repo) ||
         scope.repos.includes(repo) ||
         queryRepos.some(q => shortRepo(repo).toLowerCase().includes(q)),
      [reveal, scope.repos, queryRepos]
   );
   // same idea as queryRepos/revealedRepo, but people have no reveal= list of
   // their own — muting is a plain two-state toggle, so a scope pick or an
   // author: query term is the whole reveal story
   const queryAuthors = useMemo(
      () => (query ? [...query.matchAll(/author:(\S+)/gi)].map(m => m[1].toLowerCase()) : []),
      [query]
   );
   const revealedAuthor = useCallback(
      (login: string) =>
         scope.authors.includes(login) || queryAuthors.some(q => login.toLowerCase().includes(q)),
      [scope.authors, queryAuthors]
   );
   // "is:bot" is a blanket reveal (it doesn't name a specific bot the way
   // author:<login> does), so it's a query-level flag rather than another
   // per-login predicate like revealedAuthor.
   const queryHasBotToken = useMemo(
      () => query.toLowerCase().split(/\s+/).includes('is:bot'),
      [query]
   );

   // Every off-by-default rule EXCEPT "Ignore bot PRs": hidden repos/people,
   // parked (cryo) pulls, and the drafts-mine default. Split out of
   // boardHidden below so botsBypassingHideBots (further down, feeding the CI
   // lens and Ready-to-merge) can reuse it for a bot pool that skips ONLY the
   // hideBots rule — those two surfaces need bot signal (fleet build health,
   // a merge-ready bot PR) even when a reviewer has muted bots from Review's
   // human-review surfaces.
   const boardHiddenExceptBots = useCallback(
      (p: DerivedPull) => {
         if (showAll) return false;
         const hidden = isHiddenFor(
            { login: p.data.user.login, repo: p.data.repo, isBot: isBot(p) },
            settings,
            me,
            revealedRepo,
            revealedAuthor
         );
         const cryoHidden = p.cryo && !settings.showCryo && !reveal.includes(CRYO_KEY);
         // drafts: 'mine' keeps other people's drafts quiet on the general
         // board, but not when you've deliberately looked (scoped/`author:`d
         // that person) or when GitHub explicitly requested your review — a
         // review-requested draft was vanishing even from the reviewer it was
         // requested from, the reported bug. Your own drafts always show.
         const draftHidden =
            draftsMode === 'mine' &&
            p.data.draft &&
            p.data.user.login !== me &&
            !revealedAuthor(p.data.user.login) &&
            !askedOf(p).includes(me);
         return hidden || cryoHidden || draftHidden;
      },
      [
         showAll,
         reveal,
         revealedRepo,
         revealedAuthor,
         me,
         isBot,
         settings.repoPrefs,
         settings.showCryo,
         settings.hiddenPeople,
         draftsMode,
      ]
   );

   // The one is-this-pull-off-the-board predicate: hidden repos, hidden
   // people, cryo, snoozes, and the drafts rule stay off unless a session
   // act reveals them — an explicit reveal, a scope, a repo:/author: query
   // term, or the master "show everything". Never hides your own pulls; bots
   // hide only when you turn on Ignore bot PRs (they otherwise have their own
   // fold), and a person can't hide themselves. Shared by the filter pipeline and the
   // hidden-PR ledger's counts so the ledger's number matches this predicate
   // exactly — with one deliberate exception: the CI lens and Ready-to-merge
   // read botsBypassingHideBots (below) instead of this function, so a bot
   // PR the ledger counts as hidden by "Ignore bot PRs" can still show there.
   const boardHidden = useCallback(
      (p: DerivedPull) => {
         if (showAll) return false;
         // snoozes are NOT here: a snooze only quiets the Review lens (its
         // "not today" gesture), so the Review view applies it itself and
         // every other lens still shows the pull
         // "Ignore bot PRs": a saved preference that keeps machine authors off
         // Review's human-review surfaces (they otherwise live in their own
         // low-priority fold and the queue tail). A bot named by the active
         // saved/pinned filter (revealedAuthor, via scope.authors carrying its
         // login) or a typed author:<bot> / is:bot query term still shows —
         // the same reveal story every other hidden rule gets. "Show
         // everything" still reveals them via the showAll early return above.
         // The CI lens and Ready-to-merge bypass this rule entirely, reveal or
         // not (see botsBypassingHideBots below): fleet build health and a
         // merge-ready bot PR matter regardless of this setting.
         const botHidden =
            settings.hideBots &&
            isBot(p) &&
            !revealedAuthor(p.data.user.login) &&
            !queryHasBotToken;
         return boardHiddenExceptBots(p) || botHidden;
      },
      [showAll, boardHiddenExceptBots, settings.hideBots, isBot, revealedAuthor, queryHasBotToken]
   );

   // Nudges/notifications honor the STANDING hidden-repo/hidden-person
   // settings only — never the current view's scope/query/weight/state
   // filters, and never a session reveal — so a hidden-repo (or hidden-
   // person) PR can never surface a cheer/nudge toast or desktop
   // notification. Reuses the board's own isHiddenFor with reveals pinned
   // to false, rather than a second copy of the hide logic.
   const nudgeablePulls = useMemo(
      () =>
         pulls.filter(
            p =>
               !isHiddenFor(
                  { login: p.data.user.login, repo: p.data.repo, isBot: isBot(p) },
                  settings,
                  me,
                  () => false,
                  () => false
               )
         ),
      [pulls, settings, me, isBot]
   );
   // desktop notifications watch the whole board (minus the standing hidden
   // settings above), not the current filter
   useNotifications(nudgeablePulls, me, initialized);

   // scope + hidden, but deliberately NOT free text: a query drives the global
   // Search lens (App renders <Search> instead of the current lens), so
   // filtering the whole board by it here would recompute every keystroke only
   // to feed a view that never shows while searching. Also not the Weight/State
   // filters yet: WeightFilter's live per-option counts read this pool, so
   // narrowing to one weight class doesn't make the other classes' counts
   // vanish (the same reasoning PeopleFilter's authorCounts follows).
   const preWeightScoped = useMemo(() => {
      let out = pulls.filter(p => !boardHidden(p));
      if (scope.repos.length) out = out.filter(p => scope.repos.includes(p.data.repo));
      // bots bypass the people filter on purpose: dependency bumps need review
      // no matter whose work you follow (they land in the bots fold, not lanes)
      if (scope.authors.length)
         out = out.filter(p => isBot(p) || scope.authors.includes(p.data.user.login));
      // the exclusion scope: "everyone except" — bots ride along, same as the
      // allow-list above (a dependency bump is nobody's teammate)
      if (scope.notAuthors.length)
         out = out.filter(p => isBot(p) || !scope.notAuthors.includes(p.data.user.login));
      return out;
   }, [pulls, boardHidden, scope, isBot]);

   // preWeightScoped narrowed by the Weight filter, but not yet State —
   // StateFilter's own live counts read this pool for the same
   // self-vanishing-count reason preWeightScoped exists for WeightFilter
   const preStateScoped = useMemo(
      () =>
         weightSel.length
            ? preWeightScoped.filter(p => matchesWeightFilter(p, weightSel))
            : preWeightScoped,
      [preWeightScoped, weightSel]
   );

   const scoped = useMemo(
      () =>
         stateSel.length
            ? preStateScoped.filter(p => stateSel.includes(actionState(p, me)))
            : preStateScoped,
      [preStateScoped, stateSel, me]
   );

   // memoized so the arrays keep their identity across unrelated re-renders
   // (each keystroke, settings toggle, and heartbeat re-runs App)
   const humans = useMemo(() => scoped.filter(p => !isBot(p)), [scoped, isBot]);
   const bots = useMemo(() => scoped.filter(isBot), [scoped, isBot]);

   // Bots that pass every hidden rule except "Ignore bot PRs": hidden
   // repos/people, cryo, and the drafts rule still apply, and the active
   // repo scope / weight / state filters narrow it the same way they narrow
   // `scoped` (scope.authors/notAuthors don't need repeating here — bots
   // already bypass both in preWeightScoped above). Free text is left out for
   // the same reason as preWeightScoped: a query shows the Search lens, not
   // this pool's CI/Ready surfaces. Only the hideBots-specific exclusion is
   // skipped. Feeds the CI lens and Ready-to-merge (below), the two surfaces
   // that need bot signal regardless of hideBots.
   const botsBypassingHideBots = useMemo(() => {
      let out = pulls.filter(p => isBot(p) && !boardHiddenExceptBots(p));
      if (scope.repos.length) out = out.filter(p => scope.repos.includes(p.data.repo));
      if (weightSel.length) out = out.filter(p => matchesWeightFilter(p, weightSel));
      if (stateSel.length) out = out.filter(p => stateSel.includes(actionState(p, me)));
      return out;
   }, [pulls, isBot, boardHiddenExceptBots, scope.repos, me, weightSel, stateSel]);
   // The CI lens's pool: `scoped` (which already respects hideBots, escape
   // hatch included) plus whatever bot the bypass pool above adds back —
   // deduped by key so a bot already visible in `scoped` (hideBots off, or
   // individually revealed) is never doubled.
   const ciPulls = useMemo(() => {
      const scopedKeys = new Set(scoped.map(p => pullKey(p.data)));
      const extraBots = botsBypassingHideBots.filter(p => !scopedKeys.has(pullKey(p.data)));
      return extraBots.length ? [...scoped, ...extraBots] : scoped;
   }, [scoped, botsBypassingHideBots]);
   // every known repo with its open-PR count — feeds the Filters popover and
   // the Settings repo manager. Includes pref'd repos at 0.
   const repoCounts = useMemo(() => {
      const m = new Map<string, number>();
      for (const name of Object.keys(settings.repoPrefs)) m.set(name, 0);
      for (const p of pulls) m.set(p.data.repo, (m.get(p.data.repo) ?? 0) + 1);
      return [...m.entries()]
         .map(([name, count]) => ({ name, count }))
         .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
   }, [pulls, settings.repoPrefs]);

   // "recently shipped" must follow the same scope as the open lanes above it —
   // narrowing to one repo or author shouldn't still show the whole org's
   // merges. Closed PRs are PullData (no derived cryo/reveal), so apply the
   // durable repo visibility plus the active repo/author scope.
   const scopedClosed = useMemo(() => {
      let out = closed;
      if (!showAll)
         out = out.filter(
            p =>
               !isHiddenFor(
                  { login: p.user.login, repo: p.repo, isBot: isBotLogin(p.user.login, extraBots) },
                  settings,
                  me,
                  revealedRepo,
                  revealedAuthor
               )
         );
      if (scope.repos.length) out = out.filter(p => scope.repos.includes(p.repo));
      if (scope.authors.length) out = out.filter(p => scope.authors.includes(p.user.login));
      return out;
   }, [
      closed,
      showAll,
      settings.repoPrefs,
      settings.hiddenPeople,
      revealedRepo,
      revealedAuthor,
      scope,
      me,
      extraBots,
   ]);

   // The Projects tab counts every person's PR, drafts and hidden repos
   // included, whatever the filter bar narrows (it isn't shown there): a
   // project's size can't depend on one viewer's review preferences, and a
   // project whose PRs are filtered out mustn't look finished. Bots are
   // left out, as in the API.
   const allProjectPulls = useMemo(() => pulls.filter(p => !isBot(p)), [pulls, isBot]);
   const allProjectClosed = useMemo(
      () => closed.filter(p => !isBotLogin(p.user.login, extraBots)),
      [closed, extraBots]
   );
   // how each PR's project stands, for the review board's lanes: counted
   // over every person's PR, as every Projects view counts them
   const standing = useProjectStanding(projectLabelPrefix);
   const reviewStanding = useMemo(
      () => pullStanding(standing, allProjectPulls, projectLabelPrefix),
      [standing, allProjectPulls, projectLabelPrefix]
   );

   // the hidden-PR ledger's numbers: stable per-category sizes (what each
   // rule covers, whether or not a session reveal currently shows it) plus
   // the live currently-hidden total for the trigger label
   const hiddenCounts = useMemo(() => {
      const c = { parked: 0, drafts: 0, hiddenRepos: 0, hiddenPeople: 0, bots: 0, hiddenNow: 0 };
      for (const p of pulls) {
         if (p.cryo) c.parked++;
         if (p.data.draft && p.data.user.login !== me && !askedOf(p).includes(me)) c.drafts++;
         if (repoHidden(p.data.repo, settings.repoPrefs)) c.hiddenRepos++;
         if (
            p.data.user.login !== me &&
            !isBot(p) &&
            personHidden(p.data.user.login, settings.hiddenPeople)
         )
            c.hiddenPeople++;
         if (isBot(p)) c.bots++;
         if (boardHidden(p)) c.hiddenNow++;
      }
      return c;
   }, [pulls, me, settings.repoPrefs, settings.hiddenPeople, isBot, boardHidden]);

   // a query no longer scopes the board (it shows the Search lens instead), so
   // the header's "X of Y" only reflects the repo/people filters
   const isScoped = scope.repos.length || scope.authors.length;

   // what a "Save current filter…" click right now would capture — reads the
   // same hashState the write-effect above builds, so a saved filter's hash
   // always matches what location.hash would read at this moment
   const currentHash = useMemo(() => buildHash(hashState), [hashState]);
   // gates the saved-filters panel's "Save current filter…" row (query box)
   // and its muted hint row (the header "Saved" menu) — one definition
   // (FilterChips.tsx) so the two surfaces can't disagree with FilterChips'
   // own "Clear filters" about what counts as active
   const sessionActive = hasActiveFilters({
      reveal,
      showAll,
      draftsMode,
      defaultDraftsMode: settings.draftsMode,
      scope,
      weightSel,
      stateSel,
   });

   // every search both doors show; the pinned ones become the bar's chips
   const allSearches = useAllSavedFilters();
   const pinnedSearches = useMemo(() => allSearches.filter(f => f.pinned), [allSearches]);

   // an avatar click anywhere lands on that person's board: their login
   // becomes the authors scope (visible in the bar, clearable there too)
   // a user picking a lens leaves search: clear the query so the chosen lens
   // actually renders (a lingering query keeps the Search lens up)
   const goToLens = useCallback((id: Lens) => {
      setQuery('');
      setLens(id);
      // the Projects tab, clicked from a project page, goes back to the list
      if (id === 'projects') setProjectsNav(cur => ({ ...cur, project: null, initiative: null }));
   }, []);
   // a PR's project, from its state popover anywhere on the board: the
   // Projects tab opens on that project's page, the board's filters kept
   const onProject = useCallback((slug: string) => {
      setQuery('');
      setLens('projects');
      setProjectsNav(cur => ({ ...cur, project: slug, initiative: null }));
   }, []);
   // and the Team lens shows the result
   const onPerson = useCallback(
      (login: string) => {
         setScope({ ...scope, authors: [login], notAuthors: [] });
         setQuery('');
         setLens('team');
      },
      [scope, setScope]
   );
   // the whole-board parent lookup for stacked pulls: built once over every
   // pull (not the scoped/filtered view a given lane renders), so a row whose
   // parent got filtered out of ITS list can still name it (see model/stack.ts)
   const parentOf = useMemo(() => buildParentLookup(pulls), [pulls]);
   // the age baseline is RELATIVE: the board's longest-open pull sets the
   // full track, everything else is a fraction of it — "how long has this
   // waited, relative to what waiting looks like here"
   const maxAgeDays = useMemo(() => pulls.reduce((m, p) => Math.max(m, p.ageDays), 1), [pulls]);
   // stable identity so memo(Row) can skip untouched rows on socket bursts.
   // laneCap resolves per-lens (falling back to the global default) — safe to
   // read the current `lens` here because only one lens's view ever mounts at
   // a time, so rowOpts never has to carry more than one lens' cap at once.
   const rowOpts: RowOptions = useMemo(
      () => ({
         me,
         lastSeen,
         onPerson,
         maxAgeDays,
         ageWarnDays: settings.ageWarnDays,
         ageRotDays: ageRotDays(settings.ageWarnDays),
         ageDisplay: settings.ageDisplay,
         compact: settings.density === 'compact',
         laneCap: settings.laneCapByLens[lens] ?? settings.laneCap,
         parentOf,
         isBotAuthor,
         onProject,
      }),
      [
         me,
         lastSeen,
         onPerson,
         maxAgeDays,
         settings.ageWarnDays,
         settings.ageDisplay,
         settings.density,
         settings.laneCap,
         settings.laneCapByLens,
         lens,
         parentOf,
         isBotAuthor,
         onProject,
      ]
   );

   const mineCount = humans.filter(p => p.data.user.login === me).length;
   const onProjects = lens === 'projects';
   // the Projects views whose own find box takes "/" (their inputs carry
   // aria-keyshortcuts="/", which hooks.ts focuses before the PR search)
   const viewFinds =
      onProjects &&
      !searching &&
      !projectsNav.project &&
      ['overview', 'roadmap', 'people'].includes(projectsNav.view);
   // a tab's count rides as the corner badge (out of flow), so it appearing
   // when data lands can never widen the tab and shove the strip sideways
   const tab = (id: Lens, label: string, count?: number) => (
      <button
         type="button"
         aria-current={lens === id && !searching ? 'page' : undefined}
         aria-label={count ? `${label}, ${count} of yours open` : undefined}
         onClick={() => goToLens(id)}
         className={`pressable relative shrink-0 rounded-lg border-0 px-3 py-2 text-sm font-medium whitespace-nowrap ${
            lens === id && !searching
               ? 'bg-secondary text-ink'
               : 'bg-transparent text-ink-2 hover:text-brand'
         }`}
      >
         {label}
         {count != null && count > 0 && <CornerBadge text={String(count)} />}
      </button>
   );

   // The "recently shipped" fold only exists on Review and My work — the
   // other four lenses have nowhere for the shipped-catch-up toast to jump to.
   // Its count must match what that fold will actually render (scopedClosed
   // for Review, self-authored closed for My work), not the raw org-wide
   // closed count, or the toast could promise a jump the fold can't deliver
   // (count 0, fold not rendered at all).
   const shippedFoldId =
      lens === 'review' ? 'review:shipped' : lens === 'mine' ? 'mine:shipped' : null;
   const shippedFoldCount =
      lens === 'review'
         ? scopedClosed.length
         : lens === 'mine'
         ? closed.filter(p => p.user.login === me).length
         : 0;
   // memoized: this feeds the shippedExtras useMemo below, which feeds
   // useToasts' extras effect — a fresh identity every render would re-run
   // that chain on every unrelated keystroke/toggle while on these lenses
   const jumpToShipped = useMemo(
      () =>
         shippedFoldId
            ? () => {
                 const id = shippedFoldId;
                 openFold(id);
                 // openFold's write lands via useSyncExternalStore, so the fold's
                 // `open` attribute (and the height its rows add) commits on the
                 // next paint, not synchronously in this handler — wait a frame so
                 // the scroll lands on the expanded fold, not the collapsed one.
                 requestAnimationFrame(() => {
                    const el = document.getElementById(foldDomId(id));
                    if (!el) return;
                    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
                    el.classList.add('fold-flash');
                    setTimeout(() => el.classList.remove('fold-flash'), 900);
                 });
              }
            : undefined,
      [shippedFoldId]
   );

   // the "shipped while you were away" catch-up, now a single info toast instead
   // of a standing banner. Scope-filtered (respects the active repo/author/hidden
   // filters via scopedClosed) and relevance-gated inside shippedToast (yours or
   // reviewed only) so an org merge you never touched never interrupts. Suppressed
   // entirely while a text query is active — you're searching, don't distract.
   const shippedExtras = useMemo<Toast[]>(() => {
      if (query) return [];
      const backlog = scopedClosed.filter(
         p => (closedEpoch(p) || 0) > lastSeen && shipRelevance(p, me) !== null
      );
      const base = shippedToast(backlog, me);
      if (!base) return [];
      const jump = shippedFoldCount > 0 ? jumpToShipped : undefined;
      // NOTE: dismissing this toast no longer touches the last-cleared
      // baseline — a toast quietly expiring was wiping the "Recently
      // updated" ledger; only that lane's Clear button moves the state
      return [{ ...base, onAct: jump }];
   }, [query, scopedClosed, lastSeen, me, jumpToShipped, shippedFoldCount]);

   // the quick-wins toast filters the board to the small reviewable ones on the
   // review lens, instead of scrolling to just the first of the batch
   const onQuickWins = useCallback(() => {
      setQuery('');
      setLens('review');
      setWeightSel(['XS', 'S']);
   }, []);
   // pull keys the viewer snoozed in Review, so cheers skips them the way the
   // Review lane does — a snooze is "not today", not "nudge me anyway"
   const snoozedKeys = useMemo(
      () =>
         new Set(nudgeablePulls.filter(p => isSnoozed(p.data, snoozed)).map(p => pullKey(p.data))),
      [nudgeablePulls, snoozed]
   );
   const {
      toasts,
      dismiss: dismissToast,
      history: toastHistory,
      clearHistory,
      dismissHistoryItem,
   } = useToasts(
      nudgeablePulls,
      me,
      shippedExtras,
      closed,
      onQuickWins,
      initialized,
      names,
      snoozedKeys,
      reviewStanding.parked
   );

   // A fired nudge outlives the PR it points at: once that PR merges or closes
   // it drops off the board, so a bell entry like "review requested on
   // fixbot#3116" is left pointing at a dead link. Drop any panel record whose
   // PR has left the open board -- notificationStale is general across every
   // kind, and exempts the retrospective shipped recap and board-wide rewards.
   // Keyed off the FULL board, not nudgeablePulls, so hiding a repo doesn't
   // read as "done". Held until the first payload lands, or an empty pre-load
   // board would blank the panel.
   const openKeys = useMemo(() => new Set(pulls.map(p => pullKey(p.data))), [pulls]);
   const liveHistory = useMemo(
      () =>
         initialized
            ? toastHistory.filter(r => !notificationStale(r.toast, openKeys))
            : toastHistory,
      [toastHistory, openKeys, initialized]
   );

   return (
      <>
         <ToastStack toasts={toasts} onDismiss={dismissToast} />
         <header ref={headerRef} className="sticky top-0 z-10 border-b border-line bg-surface">
            {/* Logo + lenses share one line. The logo and the right-hand
                controls both float out past the centered content into the
                gutters — but only as far as a 1536px cap, so an ultrawide
                display parks them a fixed ~150px outside the content instead of
                flinging them to the screen edges. The wordmark collapses to the
                mark, and the open-count / v1 link hide, once the gutter is too
                tight (below 2xl); the tabs reserve pl/pr for the floats below
                that so nothing collides. The floats carry z-[1] so they stay
                clickable over the tab row's own box. */}
            <div className="relative mx-auto max-w-[1536px]">
               {/* the page's one h1 — heading navigation needs a root, and
                   every lane h2 needs a parent level. pointer-events-none:
                   nothing in it is interactive, and its box spans the hidden
                   wordmark's width — at narrow widths that invisible span sat
                   over the Review tab / lens menu at z-[1] and ate their
                   clicks (prod report) */}
               <h1 className="pointer-events-none absolute inset-y-0 left-4 z-[1] m-0 flex items-center gap-1.5 text-base font-semibold tracking-tight">
                  <Logo size={22} className="text-brand" />
                  <Wordmark />
               </h1>
               {/* inset-y-0 + items-center for vertical centering, NOT
                   -translate-y-1/2: a transform on this ancestor would re-base
                   position:fixed for the Settings drawer / popovers rendered
                   under it, leaving them mispositioned (invisible). */}
               <div className="absolute inset-y-0 right-4 z-[1] flex items-center gap-x-3.5">
                  {refreshProgress && (
                     // no spinner, no color — the changing number is the motion,
                     // same wording Settings' Data group shows for the same state.
                     // Out of flow (anchored left of the cluster): transient text
                     // must not shove the bell/legend/cog sideways mid-aim.
                     <span className="absolute inset-y-0 right-full mr-2 hidden items-center bg-surface pl-2 text-xs whitespace-nowrap text-ink-3 tabular-nums sm:flex">
                        {refreshAllText(refreshProgress, true)}
                     </span>
                  )}
                  <span
                     role="status"
                     className={`h-[7px] w-[7px] flex-none rounded-full ${
                        connection === 'connected'
                           ? 'conn-live bg-ok'
                           : connection === 'connecting'
                           ? // in-progress, not an alarm — the same slate hue CI
                             // running wears, not warn (which means "you owe
                             // something")
                             'bg-slate'
                           : 'bg-bad'
                     }`}
                     title={connection}
                  >
                     <span className="sr-only">live updates {connection}</span>
                  </span>
                  {/* numeral slot reserved (and blank until data lands) so the
                      count fading in doesn't nudge the connection dot on load */}
                  <span className="hidden text-xs text-ink-3 tabular-nums 2xl:inline">
                     <b className="inline-block min-w-[3ch] text-right text-ink">
                        {initialized
                           ? isScoped
                              ? `${scoped.length} of ${pulls.length}`
                              : pulls.length
                           : ''}
                     </b>{' '}
                     open
                  </span>
                  <a
                     href="/v1"
                     className="hidden text-xs text-ink-3 transition-colors duration-150 ease-out hover:text-brand motion-reduce:transition-none 2xl:inline"
                     title="the classic board"
                  >
                     v1 board
                  </a>
                  <FinishLine
                     pulls={pulls}
                     me={me}
                     extraBots={extraBots}
                     initialized={initialized}
                  />
                  <NotificationPanel
                     records={liveHistory}
                     onClear={clearHistory}
                     onDismiss={dismissHistoryItem}
                  />
                  {/* the symbol legend is a reference, not an action — drop it
                      on phones to give the header controls their room back */}
                  <span className="hidden sm:flex">
                     <Legend />
                  </span>
                  <Settings onGoToTeam={() => goToLens('team')} />
               </div>
               <div className="mx-auto flex max-w-[1240px] min-w-0 items-center px-5 py-2.5 pl-11 pr-32 sm:pr-40 2xl:px-5">
                  {/* min-w-0 + overflow-x-auto (no-scrollbar in styles.css)
                      turns a too-narrow tab strip into a swipe rather than a
                      wrap ("My work 5" splitting) or a page-widening overflow.
                      Below sm the strip no longer fits at all and that swipe
                      is undiscoverable on a phone, so it's hidden there in
                      favor of LensMenu's dropdown twin. */}
                  {/* py-1/-my-1: the scroll container clips its content box, and
                     the My-work corner badge rides 4px above its tab — the
                     padding gives the badge headroom inside the clip without
                     moving the strip (prod report: badge top shaved off) */}
                  <nav className="no-scrollbar -my-1 hidden min-w-0 shrink gap-1 overflow-x-auto py-1 sm:flex">
                     {tab('review', LENS_LABELS.review)}
                     {tab('mine', LENS_LABELS.mine, mineCount)}
                     {tab('team', LENS_LABELS.team)}
                     {projectLabelPrefix && tab('projects', LENS_LABELS.projects)}
                     {tab('classic', LENS_LABELS.classic)}
                     {tab('ci', LENS_LABELS.ci)}
                     {tab('merged', LENS_LABELS.merged)}
                     {tab('stats', LENS_LABELS.stats)}
                  </nav>
                  <LensMenu
                     className="sm:hidden"
                     lens={lens}
                     setLens={goToLens}
                     options={LENSES.filter(id => id !== 'projects' || projectLabelPrefix).map(
                        id => ({
                           id,
                           label: LENS_LABELS[id],
                           count: id === 'mine' ? mineCount : undefined,
                        })
                     )}
                  />
               </div>
            </div>
            {/* Pinned saved searches get their own line. Reviewers deliberately
                pin many (every roster earns one automatically, plus hand-saved
                ones), which overflowed the shared trigger row into a wall. A
                dedicated horizontally-scrollable strip keeps every pin one click
                away and stops a growing set from wrapping the dimension triggers
                below. Click applies it on the lens you're standing on; click
                again clears. State is a background tint; the text never changes,
                so nothing shifts. Not on Projects: every view there counts every
                PR, so a pin there would change nothing. */}
            {pinnedSearches.length > 0 && !onProjects && (
               <div className="no-scrollbar mx-auto flex max-w-[1240px] min-w-0 items-center gap-2 overflow-x-auto border-t border-secondary px-5 py-2">
                  {pinnedSearches.map(f => {
                     const active = matchesView(f.hash, currentHash);
                     const title = active
                        ? `showing ${f.name}: click to clear`
                        : `show ${f.name}: ${describeHash(f.hash)}`;
                     return (
                        <button
                           key={(f.auto ? 'team:' : 'saved:') + f.name}
                           type="button"
                           aria-pressed={active}
                           title={title}
                           aria-label={title}
                           onClick={() => applySavedFilter(active ? '' : f.hash)}
                           className={`hit pressable inline-flex max-w-[160px] shrink-0 items-center rounded-md px-1.5 py-1 text-[13px] ${
                              active ? 'bg-secondary text-ink' : 'text-ink-3 hover:text-ink'
                           }`}
                        >
                           <span className="truncate">{f.name}</span>
                        </button>
                     );
                  })}
               </div>
            )}
            <div
               className={`mx-auto flex max-w-[1240px] min-w-0 flex-wrap items-center gap-2 px-5 py-2 ${
                  pinnedSearches.length > 0 && !onProjects ? '' : 'border-t border-secondary'
               }`}
            >
               {/* the filters narrow every tab but Projects, whose views count
                   every PR (DESIGN.md), so there they'd only take room: two
                   rows of a phone's header (177px down to 106). The search
                   stays: it opens Search from anywhere */}
               {!onProjects && (
                  <>
                     <RepoFilter
                        repos={repoCounts}
                        reveal={reveal}
                        toggleReveal={toggleReveal}
                        showAll={showAll}
                        setShowAll={setShowAll}
                        scope={scope}
                        setScope={setScope}
                     />
                     <PeopleFilter pulls={pulls} scope={scope} setScope={setScope} />
                     <WeightFilter
                        pulls={preWeightScoped}
                        weightSel={weightSel}
                        setWeightSel={setWeightSel}
                     />
                     <StateFilter
                        pulls={preStateScoped}
                        stateSel={stateSel}
                        setStateSel={setStateSel}
                     />
                     <SavedFiltersMenu currentHash={currentHash} sessionActive={sessionActive} />
                     <HiddenPanel
                        counts={hiddenCounts}
                        showAll={showAll}
                        setShowAll={setShowAll}
                        reveal={reveal}
                        toggleReveal={toggleReveal}
                        draftsMode={draftsMode}
                        setDraftsMode={setDraftsMode}
                     />
                     {sessionActive && (
                        <button
                           type="button"
                           onClick={() => {
                              setScope({ repos: [], authors: [], notAuthors: [] });
                              setWeightSel([]);
                              setStateSel([]);
                              setShowAll(false);
                              setReveal([]);
                              setDraftsMode(settings.draftsMode);
                           }}
                           title="clears filters and session toggles; your team, hidden, and primary-repo choices stay"
                           className="hit pressable rounded-md px-1.5 py-1 text-[13px] text-ink-3 hover:text-brand"
                        >
                           Reset
                        </button>
                     )}
                     <span className="flex-1" />
                     {bots.length > 0 && (
                        <span className="text-xs text-ink-3 tabular-nums">
                           {n(bots.length, 'bot PR')}
                        </span>
                     )}
                  </>
               )}
               <SavedFiltersInput
                  query={query}
                  setQuery={setQuery}
                  inputRef={searchRef}
                  currentHash={currentHash}
                  sessionActive={sessionActive}
                  inputProps={{
                     'aria-label':
                        'Search all PRs, open and closed: text, #number, label:x, status:x, older:5, repo:x, author:x, weight:xs, has:action, is:draft, is:mine, is:restamp, is:asked, is:blocked, is:bot',
                     // "/" finds within a view that has its own find box
                     // (hooks.ts), so the hint only shows where "/" comes here
                     placeholder: viewFinds ? 'Search all PRs' : 'Search all PRs (press /)',
                     title: 'text, #number, label:x, status:x, older:5, repo:x, author:x, weight:xs, has:action, is:draft, is:mine, is:restamp, is:asked, is:blocked, is:bot',
                     className: `w-[210px] max-w-full grow pr-2.5 pl-8 sm:grow-0 ${textInputClass}`,
                  }}
               />
            </div>
         </header>

         {authFailed && (
            <Banner tone="bad">
               <span className="font-semibold">Sign-in failed.</span>
               <span className="text-ink-2">
                  Your session may have expired.{' '}
                  <a href="/" className="font-semibold underline">
                     Reload to sign in again
                  </a>
                  .
               </span>
            </Banner>
         )}
         {updated && (
            <Banner tone="brand">
               <span className="font-semibold">Pulldasher was updated.</span>
               <span className="flex-1" />
               <QuietButton onClick={() => window.location.reload()}>Reload</QuietButton>
            </Banner>
         )}
         {initialized && !authFailed && (connection === 'disconnected' || connection === 'error') && (
            <Banner tone="warn">
               <span className="font-semibold text-warn">Live updates lost.</span>
               <span className="text-ink-2">
                  Showing data as of {lastPayloadAt ? `${ago(lastPayloadAt)} ago` : 'page load'},
                  retrying in the background.
               </span>
            </Banner>
         )}
         <main
            className={`mx-auto mt-4 max-w-[1240px] px-5 pb-16 ${entrance ? 'settle-once' : ''}`}
         >
            {!initialized && !authFailed && (
               <div className="flex flex-col items-center gap-2 py-20 text-ink-3" role="status">
                  <span className="conn-live inline-block h-2.5 w-2.5 rounded-full bg-brand" />
                  <span className="text-sm">Loading the board…</span>
               </div>
            )}
            {/* free text is a find, not a filter: while there's a query the
                board becomes the global Search lens (open + closed, every lens,
                nothing folded), regardless of which tab was active */}
            {initialized && searching && (
               <Search
                  pulls={pulls}
                  closed={closed}
                  query={deferredQuery}
                  stale={searchStale}
                  opts={rowOpts}
                  extraBots={extraBots}
                  names={names}
               />
            )}
            {initialized && !searching && lens === 'review' && (
               <Review
                  pulls={humans}
                  bots={bots}
                  botsForReady={botsBypassingHideBots}
                  closed={scopedClosed}
                  opts={{ ...rowOpts, showSnooze: true }}
                  standing={reviewStanding}
               />
            )}
            {initialized && !searching && lens === 'mine' && (
               <Suspense fallback={null}>
                  <MyWork
                     pulls={humans}
                     closed={closed}
                     opts={rowOpts}
                     prefix={projectLabelPrefix}
                     allPulls={allProjectPulls}
                     allClosed={allProjectClosed}
                  />
               </Suspense>
            )}
            {initialized && !searching && lens === 'team' && (
               <Team
                  pulls={humans}
                  allPulls={pulls.filter(p => !isBot(p))}
                  selected={scope.authors}
                  onSelect={logins => setScope({ ...scope, authors: logins, notAuthors: [] })}
                  opts={rowOpts}
                  extraBots={extraBots}
               />
            )}
            {initialized && !searching && lens === 'classic' && (
               <Classic pulls={scoped} opts={rowOpts} />
            )}
            {initialized && !searching && lens === 'ci' && <Ci pulls={ciPulls} opts={rowOpts} />}
            {initialized && !searching && lens === 'projects' && (
               <Suspense
                  fallback={
                     <div className="py-20 text-center text-sm text-ink-3" role="status">
                        Loading projects…
                     </div>
                  }
               >
                  <Projects
                     allPulls={allProjectPulls}
                     allClosed={allProjectClosed}
                     prefix={projectLabelPrefix}
                     nav={projectsNav}
                     navigate={navigateProjects}
                     opts={rowOpts}
                     me={me}
                  />
               </Suspense>
            )}
            {initialized && !searching && lens === 'merged' && (
               <Suspense fallback={null}>
                  <Merged
                     nav={mergedNav}
                     setNav={setMergedNav}
                     repos={mergedRepos}
                     people={mergedPeople}
                  />
               </Suspense>
            )}
            {initialized && !searching && lens === 'stats' && (
               <Stats pulls={humans} closed={closed} bots={extraBots} me={me} onPerson={onPerson} />
            )}
         </main>
      </>
   );
}
