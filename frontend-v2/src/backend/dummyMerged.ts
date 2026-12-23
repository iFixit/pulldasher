import { projectOf } from '../../../shared/model/projectLabel';
import { dayOf } from '../model/days';
import { DUMMY_PROJECT_PREFIX } from './dummy';
import type { DeployStage, MergedNav, MergedPage, MergedPull } from '../model/merged';

// The dummy board's Merged tab: what /merged-data would send, lazy-loaded
// with the tab. Every stage a row can show is here on purpose (DESIGN.md:
// every mark's every standing stays visible on the bench): a few merges
// waiting for the next deploy, recent deploys, older ones that show
// nothing, one merged into another branch, and a repo with no deploy
// followed. ifixit's deploys are locked, so the lock line shows too. ops
// deploys from GitHub Actions: one deploying, one failed, the rest deployed
// or live as merged.

const TITLES = [
   'Lazy-load the INP collector for sampled visitors',
   'Header: open fallback search without a jump',
   'Psalm template analyzer storage',
   'Device pages: show the new device analysis',
   'Lock OEM wiki ids on import',
   'Docs: lefthook live config',
   'Product list placement by document id',
   'VCR: re-record cassettes for the store API',
   'Cart badge count from the header stream',
   'Guide editor: keep step order on paste',
   'Store: hide sold-out variants in the picker',
   'Answers: link duplicate questions',
   'Search: boost guides with recent edits',
   'Checkout: retry the tax quote once',
   'Translations: pick up the new Dutch strings',
];
const AUTHORS = ['danielbeardsley', 'jarstelfox', 'sctice', 'zdmitchell', 'mlahargou', 'ardelato'];
const LABELS = [['P-new-header'], ['bug'], [], ['P-store-speed', 'QAE'], []];

const HOUR = 3600;
/** ops rows (i % 5 === 1) with a stage of their own */
const OPS_STAGES: Record<number, DeployStage> = { 1: 'deploying', 6: 'failed', 11: 'live' };

function build(now: number): MergedPull[] {
   const pulls: MergedPull[] = [];
   for (let i = 0; i < 60; i++) {
      // a few hours apart at first, then spreading out over the weeks
      const ago = i < 6 ? (i + 1) * 2 * HOUR : (6 + (i - 6) * 1.7) * 6 * HOUR;
      const repo =
         i % 5 === 3 ? 'iFixit/server-templates' : i % 5 === 1 ? 'iFixit/ops' : 'iFixit/ifixit';
      const number = repo === 'iFixit/ops' ? 2200 - i : 67300 - i * 7;
      const base = repo === 'iFixit/ops' ? 'main' : i === 4 ? 'release-2026-12' : 'master';
      const stage: DeployStage =
         repo === 'iFixit/ops'
            ? OPS_STAGES[i] ?? (i % 3 ? 'deployed' : 'live')
            : repo !== 'iFixit/ifixit'
              ? null
              : base !== 'master'
                ? 'elsewhere'
                : i < 3
                  ? 'locked'
                  : 'deployed';
      const labels = LABELS[i % LABELS.length];
      pulls.push({
         id: `${repo}#${number}`,
         repo,
         number,
         title: TITLES[i % TITLES.length],
         body: '## Summary\nWhat changed and why, as the PR said it.',
         url: `https://github.com/${repo}/pull/${number}`,
         author: AUTHORS[i % AUTHORS.length],
         base,
         labels,
         project: projectOf(labels.map(title => ({ title })), DUMMY_PROJECT_PREFIX),
         additions: 20 + ((i * 37) % 400),
         deletions: 3 + ((i * 11) % 90),
         created_at: new Date((now - ago - 3 * 86400) * 1000).toISOString(),
         merged_at: new Date((now - ago) * 1000).toISOString(),
         stage,
      });
   }
   return pulls;
}

const matches = (p: MergedPull, nav: MergedNav) => {
   const words = nav.q.toLowerCase().split(/\s+/).filter(Boolean);
   const hay = [p.title, p.body, p.author, p.repo, ...p.labels].join(' ').toLowerCase();
   const day = dayOf(new Date(p.merged_at));
   return (
      words.every(w => hay.includes(w)) &&
      (!nav.repo || p.repo === nav.repo) &&
      (!nav.author || p.author === nav.author) &&
      (!nav.label || p.labels.includes(nav.label)) &&
      (!nav.project || p.project === nav.project) &&
      (!nav.since || day >= nav.since) &&
      (!nav.until || day <= nav.until)
   );
};

const PER_PAGE = 25;

export async function dummyMerged(nav: MergedNav, page: number): Promise<MergedPage> {
   const now = Date.now() / 1000;
   const all = build(now).filter(p => matches(p, nav));
   const pulls = all.slice((page - 1) * PER_PAGE, page * PER_PAGE);
   return {
      total: all.length,
      page,
      per_page: PER_PAGE,
      pulls,
      // as the server does: only the repos on this page
      deploys: Object.fromEntries(
         Object.entries(deploys(now)).filter(([repo]) => pulls.some(p => p.repo === repo))
      ),
   };
}

function deploys(now: number): MergedPage['deploys'] {
   return {
      'iFixit/ifixit': {
         tag: 'last-deploy',
         branch: 'master',
         locked: true,
         deployed_sha: 'f1bf975a3c1b',
         pending_commits: 7,
         waiting_pulls: 3,
         checked_at: Math.floor(now),
      },
      'iFixit/ops': {
         kind: 'workflows',
         branch: 'main',
         workflows: ['web-tools-deploy.yml', 'apps-script-deploy.yml'],
         deploying: 1,
         failed: 1,
         checked_at: Math.floor(now),
      },
   };
}
