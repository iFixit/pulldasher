import apiController from './api.js';
import mergedController from './merged.js';
import initiativesController from './initiatives.js';
import projectsController from './projects.js';
import roadmapController, { canWrite } from './roadmap.js';
import settingsController from './settings.js';
import {
   DONE_WHEN_MAX,
   END_KINDS,
   MAX_WEEKS,
   PILE_AGE_DAYS,
   PILE_GROWTH,
   PILE_MIN,
   ROADMAP_HEALTHS,
   ROADMAP_ORIGINS,
   ROADMAP_STATUSES,
   DECIDE_MIN_PRS,
   GROWTH_FLOOR,
   INITIATIVE_GOAL_MAX,
   INITIATIVE_KINDS,
   INITIATIVE_NAME_MAX,
   INITIATIVE_STATUSES,
   STALL_DAYS,
   UPDATE_DUE_DAYS,
   WAITS_ON_MAX,
} from '../shared/dist/index.js';

/** Every write the Projects tab can see, board and API (app.js): each one
 * that succeeds has open boards fetch again. */
export const PROJECT_WRITES = [
   '/project-issues',
   '/roadmap',
   '/initiatives',
   '/settings',
   '/api/v1/project-issues',
   '/api/v1/roadmap',
   '/api/v1/initiatives',
   '/api/v1/settings',
];

/**
 * Every /api/v1 route in one table. app.js registers them from it, and
 * GET /api/v1 lists it, so a script (or an agent) reading the list can't
 * miss a route. Each takes the caller's own GitHub token as
 * `Authorization: Bearer <token>`; a write also needs a JSON body and is
 * recorded as that token's login. A read key (config.js apiReadKeys) reads
 * only (lib/api-auth.js).
 */
export const API_ROUTES = [
   {
      method: 'get',
      path: '/api/v1/me',
      handlers: [apiController.getMe],
      does: 'The GitHub login the token belongs to',
   },
   {
      method: 'get',
      path: '/api/v1/pulls',
      handlers: [apiController.getPulls],
      does: 'Every open PR with its review state, as the review board sees it',
   },
   {
      method: 'get',
      path: '/api/v1/merged',
      handlers: [mergedController.getMerged],
      does:
         'Merged PRs, newest merge first, `per_page` (default 50, at most 200) to a `page`, with the ' +
         '`total`. ?q= words each found in the title, body, author, repo or a label; ?repo=, ?author=, ' +
         '?label= (comma lists; every label), ?project=<slug> (by label), ?since=&until= (when it ' +
         'merged: YYYY-MM-DD UTC days, both counted, or ISO times with a zone, up to but not ' +
         'counting until). Each PR’s `stage` in its repo’s deploy, where config `deploys` names a deploy ' +
         'tag: deployed, waiting (merged since the tag), locked (waiting, and the lock tag is up); or ' +
         'deploy workflows: deploying (a deploy run queued or running), deployed, failed (its deploy ' +
         'failed, nothing since went out), live (no deploy workflow ran for it); either way ' +
         'elsewhere (merged into another branch), or null (not known); `deploys` says each repo’s, ' +
         '`stale` when GitHub hasn’t given a newer one since its `checked_at`; ' +
         '`repos` lists every repo with a merge, busiest first',
   },
   {
      method: 'get',
      path: '/api/v1/projects',
      handlers: [projectsController.getProjects],
      does:
         'Every project: its issue fields, where it stands today (`stages` counts its open PRs: ' +
         'ready to merge, on hold, waiting on review, being worked on), and its numbers for ' +
         '?start=&end= (YYYY-MM-DD days, default the last 30); ?project=<slug> narrows the numbers to one. ' +
         'A PR counts toward its project label, or with none the project whose issue it links; ' +
         '`double_labeled` holds the open PRs in two. Each project says its `initiative` (slug, or null for ' +
         'Unsorted), whether it is `tracked`, and whether it `grew` while not tracked. A project Not tracked because ' +
         'its PRs are all in projects.untrackedRepos has `initiative: null` with `tracked: false`. For the ' +
         'labeling job: `status`, its plan’s status or null; `last_activity`, the team’s day (projects.timeZone) ' +
         'its newest PR opened, merged or was pushed to, the activity a plan is put down by; `examples`, up to 5 ' +
         'of its labeled PRs, open or merged, {repo, number, title, merged_at, by}, `by` "person" ' +
         '(listed first) or "job" (a bot, or a projects.machineLabelRuns window), newest first',
   },
   {
      method: 'get',
      path: '/api/v1/people',
      handlers: [projectsController.getPeople],
      does: "Per person: team, the window's numbers, reviews given, live projects, open PRs; same ?start=&end=",
   },
   {
      method: 'get',
      path: '/api/v1/retro',
      handlers: [projectsController.getRetro],
      does:
         'Where the days went in ?start=&end= (default the last 30), week by week: rows of [person, ' +
         'pr, week, days] into the people, prs (title, author, project, merged) and weeks lists. A ' +
         'day is one a person opened, merged, commented on, stamped or reviewed PRs, split across ' +
         'them; writing when they wrote the PR',
   },
   {
      method: 'get',
      path: '/api/v1/work',
      handlers: [projectsController.getWork],
      does:
         "Every plan's PRs by the dates (how many are open, the ones opened after its end, and " +
         'for a plan marked done or dropped the ones opened more than a week after), and how each ' +
         "project's attached issues stand, by slug",
   },
   {
      method: 'get',
      path: '/api/v1/issue-search',
      handlers: [projectsController.searchIssues],
      does:
         'Issues to pick from for ?q=: the issue a link or owner/repo#123 names, the issues with a ' +
         "number (#123) in every tracked repo, or GitHub's search for words in issue titles and bodies",
   },
   {
      method: 'get',
      path: '/api/v1/project-work',
      handlers: [projectsController.getProjectWork],
      does:
         'A project page for ?project=slug: each issue attached to it (by its label, by hand, or ' +
         'joined by a link from one of its PRs) with the PRs that link it, its PRs that link none ' +
         'of them, and the issues its PRs link that are not attached (`joins`: it joins on its own ' +
         'at the next hourly sync)',
   },
   {
      method: 'post',
      path: '/api/v1/project-issues',
      handlers: [canWrite, projectsController.attachIssue],
      does:
         'Add an issue to a project by hand, or put back one taken off: {project, issue} with issue ' +
         'as owner/repo#123 or a link. A missing issue is a 404; a PR, an issue outside the tracked ' +
         "organizations, or a project's own issue a 409. `inserted`: whether this put it in (false " +
         'when it was taken off before, or there already)',
   },
   {
      method: 'delete',
      path: '/api/v1/project-issues',
      handlers: [canWrite, projectsController.detachIssue],
      does:
         'Take an issue added by hand or joined by a link off a project, for good (a link never ' +
         'brings it back; adding it does): ?project=slug&repo=owner/repo&number=123. &forget=1 ' +
         'takes back an add whose POST said `inserted`, as if it was never added; undo any other ' +
         'add without it, so an issue taken off before stays off',
   },
   {
      method: 'get',
      path: '/api/v1/updates-owed',
      handlers: [roadmapController.owed],
      does:
         'The leads who owe an update, each with the plans in progress they have not updated for ' +
         `${UPDATE_DUE_DAYS} days, longest overdue first: what a reminder would send each of them. ` +
         `A plan whose PRs merged in the last ${UPDATE_DUE_DAYS} days, inside its issues' pace and, for a hard ` +
         'end, inside its end, owes none, unless its last update said at risk or off track, or its open PRs ' +
         `pile up: ${PILE_MIN} or more that grew by ${PILE_GROWTH} in ${UPDATE_DUE_DAYS} days, or whose median ` +
         `age passed ${PILE_AGE_DAYS} days. Not-tracked projects owe none`,
   },
   {
      method: 'get',
      path: '/api/v1/decide',
      handlers: [projectsController.getDecide],
      does:
         'The decisions owed now, worst first, each with its project, roadmap item, `initiative` (its home, or ' +
         'the one asked about), and reasons (see `decide`). `auto_calls`: whether Pulldasher makes the calls ' +
         'that only say what happened itself (see `decide.made_by_pulldasher`); `pending_calls`, the ones it ' +
         'makes this pass, and the reasons they answer are left out. Days ' +
         'are the team’s (config.js projects.timeZone, default America/Los_Angeles). Not-tracked projects are ' +
         'left out, but for the ones that grew',
   },
   {
      method: 'get',
      path: '/api/v1/load',
      handlers: [projectsController.getLoad],
      does:
         'Projects in flight each week against the developer count, on the roadmap (split by where the ' +
         'work came from) and not; weeks after this one as if nothing changes. ?start=&end= (default 12 ' +
         'weeks back to 26 ahead). Not-tracked projects are left out',
   },
   {
      method: 'get',
      path: '/api/v1/roadmap',
      handlers: [roadmapController.list],
      does:
         'Every roadmap item in priority order (top first), each with its latest update and `lately` ' +
         '(read only): PRs merged in the last 14 days, open PRs by stage, how many more are open than 14 days ' +
         'ago (`grew`) and their median age in days (`medianAge`), newest PR activity, its issues’ pace. ' +
         'What the board reads off them: `in_progress` (marked so, or planned with PRs moving since its ' +
         'start, which the board shows as In progress) and `standing`, where its updates stand: `owed` ' +
         '(its lead owes one), `vouched` (none owed: its PRs vouch for it), `current` (its latest stands), ' +
         'or null (none yet, none owed). `untracked`: its project is Not tracked, so it owes nothing and ' +
         'counting views leave it out',
   },
   {
      method: 'post',
      path: '/api/v1/roadmap',
      handlers: [canWrite, roadmapController.create],
      does:
         'Add an item at the bottom: {name, project?, team?, lead?, status?, origin?, start?, weeks?, end_kind?, ' +
         'done_when?, notes?, waits_on?}; no end_kind means soft. ' +
         'For a project, no start means its issue’s Start date, and its issue’s Priority places it above the first ' +
         'plan under way whose issue says lower',
   },
   {
      method: 'put',
      path: '/api/v1/roadmap/order',
      handlers: [canWrite, roadmapController.reorder],
      does: 'Set the whole order: {ids} naming every item once, top first; 409 with the current list if it changed',
   },
   {
      method: 'get',
      path: '/api/v1/roadmap/:id',
      handlers: [roadmapController.get],
      does: 'One item with its latest update',
   },
   {
      method: 'patch',
      path: '/api/v1/roadmap/:id',
      handlers: [canWrite, roadmapController.update],
      does:
         'Change only the fields sent; null or "" clears an optional one. {restore: true} alone puts back ' +
         'a removed item as it was, with its updates and its place',
   },
   {
      method: 'delete',
      path: '/api/v1/roadmap/:id',
      handlers: [canWrite, roadmapController.remove],
      does: 'Take an item off the roadmap; its updates are kept, so PATCH {restore: true} puts it back',
   },
   {
      method: 'post',
      path: '/api/v1/roadmap/:id/move',
      handlers: [canWrite, roadmapController.move],
      does: 'Move one item just above another: {before: <id>}, or {before: null} for the bottom',
   },
   {
      method: 'get',
      path: '/api/v1/roadmap/:id/updates',
      handlers: [roadmapController.updates],
      does: "An item's updates, newest first, each with the plan as it stood then",
   },
   {
      method: 'post',
      path: '/api/v1/roadmap/:id/updates',
      handlers: [canWrite, roadmapController.postUpdate],
      does: 'Post an update: {health, body?}',
   },
   {
      method: 'delete',
      path: '/api/v1/roadmap/:id/updates/:update',
      handlers: [canWrite, roadmapController.removeUpdate],
      does:
         'Take back an update you posted; returns the latest update now ({update}, null with none). ' +
         "403 for someone else's",
   },
   {
      method: 'get',
      path: '/api/v1/initiatives',
      handlers: [initiativesController.list],
      does:
         'Every initiative in rank order (top first): slug, name, goal, owner, kind (`initiative`, `upkeep` for ' +
         'Keep the lights on, `untracked` for Not tracked), status and `status_at`, the projects filed in it ' +
         '(`projects`: each `{project, set_by, set_at, baseline_prs}`) and `span`, read off their plans: the earliest start, ' +
         'the latest end under way, how many plans under way have an end or none, and `end_kind` (soft, ongoing, ' +
         'or ended on `ended`). A project with no filing is Unsorted',
   },
   {
      method: 'post',
      path: '/api/v1/initiatives',
      handlers: [canWrite, initiativesController.create],
      does:
         'Add an initiative, ranked last: {slug, name, goal?, owner?, kind?}; 409 when the slug is taken, or ' +
         'when one of kind upkeep or untracked already exists (there is one of each)',
   },
   {
      method: 'put',
      path: '/api/v1/initiatives/file',
      handlers: [canWrite, initiativesController.file],
      does:
         'File a project: {project, initiative: <slug> or null for none, expect?, baseline_prs?, set_at?, undo?}. ' +
         '`expect` is the home you saw (a slug or null); 409 with the current `home` when it changed. 409 when ' +
         'the initiative is closed, unless it is an undo (`undo: true`, or `set_at` sent). null is a 409 for a ' +
         'project Not tracked because its PRs are all in projects.untrackedRepos, unless it is an undo. ' +
         'Answers `project` as its label spells it, `before` and `home` (initiative, set_by, set_at, ' +
         'baseline_prs); undo by sending `before` back with its set_at, baseline_prs and `undo: true`. ' +
         'Into Not tracked with no baseline_prs, the count is its old baseline plus the PRs since (when it was ' +
         'already not tracked), else its PR count now',
   },
   {
      method: 'patch',
      path: '/api/v1/initiatives/:id',
      handlers: [canWrite, initiativesController.update],
      does:
         'Change its name, goal, owner or status (open, done, dropped). Only kind `initiative` closes (409 for ' +
         'upkeep and untracked). Closing is a 409 naming the projects in it ' +
         'still going (`live`: a plan under way or open PRs). {status: "open", restate: true} is Keep open; ' +
         '{undo: {updated_at, status_at}} puts back the times a change replaced',
   },
   {
      method: 'delete',
      path: '/api/v1/initiatives/:id',
      handlers: [canWrite, initiativesController.remove],
      does: 'Delete an initiative that holds no projects (409 while it holds any), freeing its slug',
   },
   {
      method: 'post',
      path: '/api/v1/initiatives/:id/move',
      handlers: [canWrite, initiativesController.move],
      does:
         'Move one initiative just above another: {before: <id>}, or {before: null} for the bottom. Only ' +
         'initiatives’ ranks change, never a plan’s priority',
   },
   {
      method: 'get',
      path: '/api/v1/settings',
      handlers: [settingsController.get],
      does: 'The settings people change, and whether each is saved or config.js’s',
   },
   {
      method: 'patch',
      path: '/api/v1/settings',
      handlers: [canWrite, settingsController.update],
      does:
         'Replace the developer teams, {developer_teams} (null goes back to config.js), or who ' +
         'takes turns running Decide, {decide_rotation: [logins]}, the first this week (null for nobody)',
   },
];

/** GET /api/v1 -- the route table and the rules a roadmap write is checked
 * against, so a caller can learn the API from the API. */
export function apiIndex(req, res) {
   res.json({
      auth:
         'Authorization: Bearer <your GitHub token>, from a member of the org. A read key (what the ' +
         'labeling job sends; config.js apiReadKeys holds its SHA-256) reads (GET) and never writes',
      endpoints: API_ROUTES.map(({ method, path, does }) => ({
         method: method.toUpperCase(),
         path,
         does,
      })),
      roadmap_item: {
         name: 'required on create, up to 120 characters',
         project: 'a project label slug to track its PRs, or null',
         team: 'a developer team name, or null',
         lead: 'a GitHub login, or null',
         status: ROADMAP_STATUSES,
         origin: {
            values: ROADMAP_ORIGINS,
            means:
               'where the work came from: asked for from above (top-down), or found by the team, ' +
               'as a fire to put out or its own pick (bottom-up); null until someone says',
         },
         start: 'YYYY-MM-DD; moved to its Monday',
         weeks: `a whole number, 1 to ${MAX_WEEKS}`,
         end_kind: {
            values: END_KINDS,
            means:
               'how firm its end is: hard, a commitment Decide asks about once it passes; soft, an ' +
               'estimate shown on the roadmap and never asked about (the default); ongoing, upkeep with ' +
               'no end, whatever its weeks say',
         },
         done_when: `one line on what finished looks like, up to ${DONE_WHEN_MAX} characters; line breaks become spaces`,
         notes: 'up to 2000 characters',
         auto_note:
            'read only: why Pulldasher last changed it on its own, and `auto_at` when; null when it never has',
         waits_on: `ids of other items this one waits on, at most ${WAITS_ON_MAX}, never a loop`,
      },
      initiative: {
         slug: 'required on create, a label-style slug like site-speed; kept for good',
         name: `required on create, up to ${INITIATIVE_NAME_MAX} characters`,
         goal: `one line, up to ${INITIATIVE_GOAL_MAX} characters`,
         owner: 'a GitHub login, or null: orders its projects and takes the calls for ones with no lead',
         kind: { values: INITIATIVE_KINDS, means: 'set on create: upkeep is Keep the lights on, untracked is Not tracked' },
         status: INITIATIVE_STATUSES,
      },
      update: {
         health: ROADMAP_HEALTHS,
         body: 'up to 2000 characters, may be empty',
      },
      decide: {
         reasons: {
            new: `in flight with ${DECIDE_MIN_PRS} or more PRs (open, or merged in the last 14 days) and never a roadmap item; since = its first open PR’s day`,
            stalled: `open PRs with no activity for ${STALL_DAYS} days or more, and no call since`,
            over: 'a plan under way with a hard end ended `weeks` ago and its project still has PRs open',
            ended: 'a plan under way with a hard end ended `weeks` ago with no PRs open: probably done',
            missed:
               'its target date `due` passed with `open` PRs open, and the plan hasn’t changed since',
            off_track: 'its latest update says off track, and the plan hasn’t changed since',
            at_risk: 'its latest update says at risk, and the plan hasn’t changed since',
            issue_closed:
               'its project issue was closed (`as` done or dropped, `on` a day) after the plan last changed, and the plan is still under way; `open` = its PRs still open',
            reopened:
               'marked done or dropped a week ago or more (`by` the roadmap or by closing the issue), but `open` PRs are still open',
            moving: 'parked, but its PRs changed after it was parked',
            issues_done:
               'every issue in its project is closed (`done`, `dropped`), and the plan running today hasn’t changed since the last one closed; `open` = its PRs still open',
            unfiled: `in no initiative, with ${DECIDE_MIN_PRS} or more PRs or a plan under way (asked once any initiative exists; a project asked \`new\` is filed from that call)`,
            no_project:
               'an active plan with no project, which can’t be filed in an initiative until it has one (asked once any initiative exists); answer by PATCHing its `project`',
            untracked_grew: `not tracked, and opened \`since\` PRs since it was set so: at least its count then (\`baseline\`) and ${GROWTH_FLOOR}`,
            goal_reached:
               'no project of the open `initiative` has a plan under way or PRs open, every plan in it stopped 14 days ago or more, and no project with no plan merged lately; Keep open quiets it until a plan or filing in it changes',
            reopened_in_closed:
               'its `initiative` is closed (`as` done or dropped), but it has open PRs or a plan under way again: the same rule that refuses a close. On the project’s own row when it has one',
         },
         made_by_pulldasher:
            'With config.js projects.autoCalls true (off by default), Pulldasher makes these calls itself after each ' +
            'work sync, recorded as `pulldasher` with why in the item’s `auto_note`. Decide leaves a reason out ' +
            'only when a call this pass answers it: `new` (a plan in progress with no end, made for any project ' +
            'with 3 or more PRs open or merged in the last 14 days, merged bursts too, unless one was ever ' +
            'removed), `reopened` and `moving` (back in progress once a PR opens, or an open PR is labeled in, ' +
            'after the status was set: 1 for a parked plan, 2 for a done or dropped one, and never once its issue ' +
            'closed after its last change), `issue_closed` and `issues_done` with no PRs open (done, or dropped when closed as ' +
            'not planned), and `ended` while nobody changed its status since its end; a plan being finished is ' +
            'asked nothing more. A PR the labeling job filed counts toward a pick-up or a new plan once its label ' +
            'is projects.settleDays old (default 3), and toward a pick-up only by when it opened; a person’s ' +
            'label counts at once. An empty lead a person may have cleared (they changed the plan since its PRs ' +
            'last moved) stays empty. It also parks a plan in progress after projects.idleDays ' +
            '(default 28) with no PR opened, merged or pushed, no update and no change by a person, and fills an ' +
            'empty lead on a plan under way with its issue’s assignee, else the author of the most PRs in the ' +
            'last 60 days. A person’s write wins: change it back as usual',
         to_clear:
            'Make the call as a roadmap write. With no item: POST /api/v1/roadmap {name, project, status, ' +
            'start, weeks, end_kind: "hard"}. With one: PATCH /api/v1/roadmap/:id with {status: "active", weeks, ' +
            'end_kind: "hard"} to commit, {end_kind: "ongoing"} for upkeep with no end, ' +
            '{status: "parked"}, {status: "done"}, or {status: "dropped"}. Any PATCH to an item counts as ' +
            `a decision, and quiets a stall for ${STALL_DAYS} days. Initiative calls are writes to ` +
            'PUT /api/v1/initiatives/file (unfiled; untracked_grew: file it in the Not tracked initiative again ' +
            'to keep it, or elsewhere) or PATCH /api/v1/initiatives/:id (goal_reached: status done or dropped, ' +
            'or {status: "open", restate: true} to keep it open; reopened_in_closed: status open).',
      },
      settings: {
         developer_teams:
            'an object of team name to GitHub logins, {"Store": ["dana", "erin"]}; a login on one team at most',
      },
   });
}
