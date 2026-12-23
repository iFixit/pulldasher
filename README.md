# Pulldasher

[![Build](https://github.com/iFixit/pulldasher/actions/workflows/build.yml/badge.svg)](https://github.com/iFixit/pulldasher/actions/workflows/build.yml)

Pulldasher is self-hosted to-do list for GitHub repositories.
Pulldasher tracks your pull requests and displays them according to their
current state. It sports a flexible template system, allowing you to customize
it extensively without touching the core code.

![pulldasher-image](https://cloud.githubusercontent.com/assets/2539016/11315808/78af398e-8fad-11e5-81d4-b59ae6109dec.png)

Pulldasher is written primarily in JavaScript, using Node.js. See the
[`package.json`](package.json/) for more on the front and back-end
dependencies, respectively.

To run Pulldasher, you'll need MySQL as well as Node. MySQL is used for
statistics-gathering and some sorting and filtering.

## Getting Started

### Run a MySQL Container

1. `docker run --name="test-mysql" -e "MYSQL_ROOT_PASSWORD=mypassword" -d mysql`
   - If you leave the root password as `mypassword`, DO NOT MAKE THIS CONTAINER ACCESSIBLE FROM THE INTERNET.

### Preparing Pulldasher

1. `git clone https://github.com/iFixit/pulldasher`
2. `cd pulldasher`
3. `cp config.example.js config.js`
4. `$EDITOR config.js`
   - Use your favorite editor in place of `$EDITOR`
   - Edit the config.js file to reference correct URLs and above MySQL DB
5. `docker build -t pulldasher .`

### Running Pulldasher

6. `docker run --name="test-pulldasher" --publish 8080:8080 -d pulldasher`

### Upgrading

Run `bin/migrate-missing` in the new image before switching to the new version. Check the table
sizes first and run it at a quiet time: each `ALTER` copies its table and blocks writes.

GitHub's comment and review ids passed 2^32 in 2026, while the columns holding them were
`int unsigned`. The bigint migrations (0043-0045) fix the columns; what the old ones left
depends on MySQL's `sql_mode` at the time. Outside strict mode each new id was clamped to
4294967295, so a repo's new comments and reviews overwrote one row. In strict mode
(`STRICT_TRANS_TABLES`) they were refused instead, and never saved. In order:

1. Check the sizes of `comments`, `reviews` and `pull_signatures`:
   `SELECT table_name, table_rows, ROUND(data_length / 1048576) AS mb FROM information_schema.tables WHERE table_schema = DATABASE();`
2. At a quiet time, `bin/migrate-missing` in the new image.
3. Switch to the new version.
4. `bin/repair-clamped-ids` lists what the clamp left and changes nothing: the clamped rows,
   when each kind's ids passed 2^32 (read from the newest rows under 2^32), and the pulls the
   DB names. It says so when MySQL is strict.
5. `bin/repair-clamped-ids --apply` also asks GitHub for every pull in those repos updated
   since then, refreshes them all, and then deletes the clamped rows. Rows owned by an issue,
   or with no repo, are deleted without a refresh. Any failure deletes nothing: rerun it, and
   the pulls already refreshed are skipped. Pulls or repos GitHub can't find or refuses are
   listed; once you've checked them, `--apply --skip-unreachable` goes on without them.
   `--since=YYYY-MM-DD` sets the start by hand when the data can't give one. The progress
   file is in the container's temp folder, so run it with `docker exec` in the running
   container (or point `--state=FILE` at a mounted folder).

If MySQL was strict while the columns were `int`, nothing is clamped but those comments,
reviews and signatures are missing: run `bin/refresh-all-pulls` once after step 3 to read
every pull back.

## Use

Pulldasher is driven by tags in pull requests and pull comments. Normally, it
assumes that two code review and one quality assurance signoff will be
required per pull. This can be adjusted on a per-pull basis by using the
`cr_req` and `qa_req` tags in a pull description. For example, if you write a
pull that touches some really dangerous code, you might add the `cr_req 3` and
`qa_req 2` tags to it, requiring three CR signoffs and two QA signoffs before
the pull is considered ready. Conversely, if a pull only touches test code, you
might put only `qa_req 0` on it to say that it doesn't need to be QAed, since
it should break tests if there's anything wrong with it.

When you CR a pull, you can either approve it on GitHub (using GitHub's native
**Approve** review action) or add a comment containing `CR :emoji:`.
(`emoji` is simply a word or words between colons; we often use GitHub emoji,
which follow this format.) A GitHub approval and a `CR :emoji:` comment are both
considered _signoffs_. Pulldasher will update the pull's display to indicate
that one of the required CRs is completed. Similarly, when you QA a pull, add a
comment containing `QA :emoji:`, and the number of QA signoffs will increase.

To honor GitHub approvals, enable the **Pull request reviews** webhook event on
tracked repositories. Set `useGithubApprovalForCr: false` in `config.js` to
disable this and require `CR :emoji:` comments (legacy behavior).

## Feature Details

### CR Leaders/QA Leaders

The lists of CR Leaders and QA Leaders at the top of Pulldasher are displays of
the number of signoffs by each person in each category which are currently visible
on Pulldasher. They do not take into account merged or closed pulls. They can be
fun to see who’s been doing a lot of CR recently, and they can be helpful in
balancing the number of CRs you’re doing versus everyone else.

### Dark Mode

Pulldasher supports a dark mode! See the button in the nav bar

### Filter Parameters

Two query string parameters are available to filter the displayed pulls:

1. `assigned`: Providing a comma-separated list of usernames to the `assigned`
   parameter will filter the pulls to only those assigned to those users.

   `ex. https://pulldasher.example.com?assigned=copperwall,scotttherobot,davidrans`

2. `milestone`: Providing a comma-separated list of milestones to the
   `milestone` parameter will filter the pulls to only those on the specified
   milestones.

   `ex. https://pulldasher.example.com?milestone=site-redesign,12/5,12/19`

### Projects

An optional tab for whoever plans the work: which projects the open PRs
serve, who is on each, how they are moving, and a roadmap to plan them on.
Everything but the roadmap is read from GitHub; something else (a person,
or a job) files the PRs:

- A PR joins a project through one label, `P-<slug>`. PRs that fit no
  project get `P-misc`. Keep a label to 32 characters with no spaces:
  that's what Pulldasher's label table and filter box hold.
- A project's record is the issue in the projects repo carrying the same
  label; with no projects repo, names come from labels. The issue's title
  is the project's name, its
  assignee the lead, its milestone (and due date) the target,
  `parent:<slug>` labels its parents (any number), and an `ongoing` label
  marks work with no end. GitHub's own issue fields show too: its Start
  date, its Priority, and its Target date, which wins over a milestone,
  since it's set on that one issue. Close it as completed when it's done, or as not
  planned when it's dropped or merged into another. Labeling an issue in
  the projects repo is also how a project starts before it has a PR. An
  issue with the label in any other repo is work inside the project and
  never renames it.

Turn it on with the `projects` block in `config.js` (see
`config.example.js`): a projects repo if you want one, and `developerTeams`, the teams
whose members count as developers (anyone else with a PR is a
non-developer, whose work needs a developer's review). The teams can also
be edited from the People view or the API; saved ones replace
`developerTeams` until someone goes back to it. Send Issues events in the
tracked repos' webhook, and give a projects repo the same webhook, so a
newly labeled issue shows up right away; an hourly pass catches what a
webhook missed.

The tab has five views and a page per project:

- **Overview**: where the plans stand (the latest update on every item in
  progress, worst first, which copies as text for a status email),
  headline numbers (how many calls Decide has waiting, then a date
  range's numbers, each compared with the same number of days before),
  whether the backlog is growing (the PRs open each day, and the PRs
  opened and merged each week), where the time went (the projects that
  took the most developer-days, a door to Look back), and every
  project on one list you can sort, group by parent, lead or team,
  search, and download as CSV, each with how its roadmap plan is going.
  A project's own page shows its plan and latest update too.
- **Decide**: the calls owed now, as a list that empties: projects with 3
  or more PRs (open, or merged in the last 14 days) and no decision, plans
  past their end or their target date, stalls (open PRs with no activity
  for 21 days), updates that say at risk or off track, work marked done or
  dropped (on the roadmap or by closing its issue) whose PRs are still
  open, and parked work whose PRs moved. Each row says why it's there, with
  its team, size and target, and takes one click: commit through the end
  of a coming month or quarter, park, finish, or drop. The row can also say
  where the work came from, saved with the call. People take turns running
  the list, a week each: it names this week's and next week's, and the
  turns can be changed in place or with `PATCH /api/v1/settings`. A team's lead can
  take just their team's rows, and copy them as text for a meeting's
  notes. It weighs every project, whatever the filter bar narrows the
  other views to. The tab's label counts what's left. With automatic
  calls on (below), it leaves out a reason only when Pulldasher makes a
  call that answers it, and asks the rest as before.
- **Roadmap**: the plan set against everything actually in flight. Across
  the top, how many projects were in flight each week (from their PRs)
  and, for the weeks ahead, the plans plus every project big enough to owe
  a decision that has none, as if nothing changes, against a line at the
  number of
  developers. Below, the plans in priority order, then every live project
  with no plan, one click from being planned.
  - By month or by quarter; click a quarter or a month to fill the width
    with it, and zoom out or step to the next one from the toolbar. Or
    now, next and later, without week dates, for readers outside
    engineering.
  - Click a week in the load chart to see only what was in flight then, or
    a count to see only those ("with no plan"). Find narrows by name,
    lead or team.
  - Each plan can say where its work came from: asked for from above
    (top-down), or found by the team, as a fire to put out or its own pick
    (bottom-up). Once the rows are narrowed to the plans, the load chart
    splits its roadmap count that way, and a click on one shows only those
    plans.
  - Drag rows to set priority, drag a bar to move it and its edge to change
    its length. A click on a bar opens the plan's details under its row,
    where Decide's calls commit it through a month or a quarter in one
    click, and Edit details holds the rest.
    Team lanes say the most each team has in flight at once against its
    developers, and draw a dashed line where, in priority order, the work
    in flight outnumbers them: what's below it is what to park.
  - A linked plan still in flight past its end grows an amber "+3 wk over";
    its project's milestone is a flag with its date. An item can wait on
    others, and says so when its plan starts before one of them ends.
    Parked work is stopped for now without being dropped, and leaves the
    load.
  - Each item takes updates: on track, at risk or off track, and a note,
    kept as a history. Work in progress with no update for 14 days is
    flagged. The roadmap is the one thing the tab stores itself, in the
    `roadmap_items` and `roadmap_updates` tables.
- **People**: developers by team and everyone else: live projects each,
  open PRs, PRs opened and merged, and reviews given, including how many
  went to non-developers' PRs.
- **Look back**: where the time went over a date range, for a retro, in
  developer-days rather than PR counts, so a month of work outweighs a
  one-line fix. A developer-day is a day someone opened, merged, commented
  on, stamped or reviewed a PR, split across the PRs they touched that
  day, as writing (their own) or reviewing (anyone else's). Commits aren't
  counted: in a sample of 60 merged PRs they added about 4% more days,
  since PRs open and merge within a day or two.
  - Tiles open it, each against the same number of days before: the
    days, how much went to reviewing, to work on the roadmap, to fires,
    to PRs filed to no project, and how many different projects each
    person touched a week.
  - One list splits the days by project, by where the work came from, by
    whose PR it was (their own, other developers', non-developers',
    bots'), by team, by person or by repo, and can keep only the writing
    or the reviewing days. Each row draws its days week by week on one
    scale, with its share then and now, and how many of its PRs merged.
  - A row's name goes where it names: a project to its page, an origin to
    its plans, a team or person to only their days. Anywhere else on the
    row opens the PRs that took the most days and who spent them. It all
    copies as text for the retro's notes.

Pulldasher makes the roadmap calls that only say what already happened, so
the roadmap follows the work without anyone answering Decide. After each
sync of the projects' work (a webhook on a project's issue, or the hourly
pass), it:

- picks a plan up again: a parked plan whose project gets a PR opened, or
  an open PR a person labeled into it, after it was parked goes back in progress
  ("Picked up again by owner/repo#12 on 2026-10-20"). A done or dropped
  plan takes 2 such PRs, since one fix after a finish isn't a return. PRs
  that were already open when someone marked it done don't count, and
  neither does an old PR the labeling job files later: a job's PR counts
  by when it opened, not when its label went on. A plan whose project
  issue closed after the plan last changed isn't picked up: Decide asks
  about that.
- puts a plan down: a plan in progress is parked when, for `idleDays` (28),
  its project had no PR opened, merged or pushed to, nobody posted an
  update, and no person changed it.
- finishes a plan: one under way whose issue closed, or all of whose issues
  closed, with no PRs open, is done, or dropped when they were closed as not
  planned. One past its hard end with none open, its status untouched
  since, is done. Never an ongoing plan: upkeep has no end, so closed
  issues only mean nothing is asked of it, and it parks once it's idle.
- plans a project: one with 3 or more PRs open or merged in the last 14
  days that never had a plan gets one, in progress from its first open
  PR's week (or its first PR's, when all have merged) with no end, named
  by its issue or its label. A burst that already merged counts too, and
  put down parks it once it goes quiet. A plan someone removed isn't made
  again, and Not tracked, ongoing and closed projects get none. Decide's
  own question about a new project still needs a PR open.
- names a lead: a plan planned or in progress with no lead, whose status
  it isn't changing in the same pass, gets its project issue's assignee,
  else the author with the most PRs in its project over the last 60 days.
  A lead someone set is never replaced, and a plan a person changed since
  its project's PRs last moved keeps an empty lead, since they may have
  cleared it.

Each call is a roadmap write like a person's, recorded as `pulldasher`,
with why in the plan's `auto_note` and when in `auto_at` (a lead fills in
without counting as a call). Decide lists the week's under "Changed on its
own". A person's change always wins: the rules only read what happened
after a plan's status last changed, and a call that finds its plan's
status changed since it read it doesn't land. Decide, the API's and the
board's, works out the calls Pulldasher makes now and leaves out only
the reasons those answer (`pending_calls` on `/api/v1/decide`). A plan
being finished is asked nothing more.

The labeling job files PRs into projects and re-sorts its own filings at
each sweep, so a fresh label of its own is still a guess. A PR the job
labeled (a bot's label, or one inside a `machineLabelRuns` window) counts
toward picking a plan up or making a new one only once that label is
`settleDays` old (3 by default). A PR a person labeled, or one that joins
by an issue link, counts at once.

It's off until `autoCalls: true` is set in config.js's `projects`, and
while it's off Decide asks those calls. To turn it on:

1. Deploy.
2. On the server, run `bin/auto-calls` to see what it would do now. It
   writes nothing.
3. Run `bin/auto-calls --at <the day 28 days from today>` to see the plans
   that will be put down once a burst of new labels goes quiet. It runs
   the rules as of that day on today's PRs and plans.
4. Set `autoCalls: true`.

To put the plans where people already look, `bin/sync-issue-fields` copies
each plan under way into its project issue's Start date, Target date and
Priority fields: the plan's first Monday and last day, and Urgent for a
fire, else High, Medium or Low for work now, next or later. A team's project
board shows those fields, and the issue's history keeps every change. It
fills a field nobody has set, and changes one only if its own token set it
last, so a date a person moved stays moved; it says so instead. It's a dry
run unless given `--apply`, and its writes show as `github.token`'s account.

```sh
bin/sync-issue-fields           # what it would write
bin/sync-issue-fields --apply   # write it
```

Everything the tab shows, and every change the roadmap takes, is in the API,
Bearer-authed with the caller's own GitHub token like `/api/v1/pulls`, so a
script or a Claude session can read the projects and run the roadmap
without a browser. A job reads it with a read key instead: the labeling job
sends one as its Bearer value. config.js's `apiReadKeys` lists the SHA-256
hex digest of each key, never the key itself (`printf %s "$KEY" | sha256sum`).
A read key is let in for `GET` only, and any write with one is refused, since
it has no login to record. `GET /api/v1` lists every route with what it does,
and the rules a roadmap write is checked against:

```sh
curl -s -H "Authorization: Bearer $(gh auth token)" https://pulldasher.example.com/api/v1
```

- `GET /api/v1/projects` and `GET /api/v1/people`: each project and each
  person with where they stand today and their numbers for a window. Both
  take `start` and `end` as `YYYY-MM-DD` days (default: the last 30 days, at
  most 400), and `project=<slug>` narrows the numbers to one project. Each
  project also says what the labeling job reads: `status`, its plan's
  status (null with none), `last_activity`, the team's day
  (`projects.timeZone`) its newest PR opened, merged or was pushed to, the
  same activity a plan is put down by, and `examples`, up to 5 of its labeled PRs (`repo`, `number`,
  `title`, `merged_at`, `by`), open or merged, the ones a person labeled (`by: "person"`)
  before the job's (`"job"`), newest first. A bot's label, or one a script
  added with a person's token inside a `projects.machineLabelRuns` window,
  is the job's.
- `GET /api/v1/decide`: the calls owed now, worst first, each with its
  project, its roadmap item if it has one, and its reasons. `GET /api/v1`
  says what each reason means and which write clears it. It also names who
  runs Decide this week and next.
- `GET /api/v1/retro`: where the days went in a window (`start`, `end`,
  default the last 30 days): per person and PR, their share of active
  days, whether they wrote it, and its project.
- `GET /api/v1/updates-owed`: each lead who owes an update, with their
  plans in progress that have gone 14 days without one, longest overdue
  first. It's what a weekly reminder would send each lead; nothing sends
  it yet.
- `GET /api/v1/load`: projects in flight each week against the developer
  count, on the roadmap and not, with the weeks after this one counted as
  if nothing changes. `start` and `end` as above (default: 12 weeks back to
  26 ahead).
- `GET /api/v1/roadmap` and `GET /api/v1/roadmap/:id`: the items in
  priority order, or one, each with its latest update.
- `POST /api/v1/roadmap`, `PATCH` and `DELETE /api/v1/roadmap/:id`: add,
  change or remove an item. A removed item is kept, out of every list, and
  `PATCH` with `{"restore": true}` puts it back with its updates, place and
  waits. `POST /api/v1/roadmap/:id/move` with
  `{"before": <id>}` (or `null` for the bottom) moves one item without
  sending the whole order; `PUT /api/v1/roadmap/order` sets the whole order.
- `GET` and `POST /api/v1/roadmap/:id/updates`: an item's updates, or a new
  one, `{"health": "at_risk", "body": "..."}`. `DELETE
  /api/v1/roadmap/:id/updates/:update` takes one back; only its author can.
- `GET` and `PATCH /api/v1/settings`: the developer teams and whether
  they're saved or `config.js`'s. `{"developer_teams": {"Store": ["dana"]}}`
  replaces them; `null` goes back to `config.js`.

A write takes a JSON body and is recorded as the token's login. The board
itself uses the same handlers through `/roadmap`, with its session.

Pulldasher also re-lists every tracked repo's open PRs once an hour and
refreshes only the ones its database has wrong, so a lost webhook can't leave
a merged PR counted as open. At startup and every 20 minutes it also searches
each owner in `repos` for PRs updated in the last day and re-reads the changed
ones, which brings back a push, comment, review or stamp whose webhook was lost.
A check result alone doesn't count as an update on GitHub, so one lost on its own
waits for the PR's next change, or for **Refresh all** if the board still shows
the check as running. Anything else lost for over a day waits for either one.

## Architecture

When first started, the Pulldasher server fetches information about the current
pulls in the repo from GitHub. It then monitors GitHub hooks for updated
information on the current pulls. When a client connects initially, the server
authenticates it and then (assuming it passes) sends it a data dump of the
active pulls. The main filtering and sorting of pulls takes place on the client
side.

## Customization

### Signatures

Signatures are customizable through `config.js`.

The defaults are

```
# Give a code review or quality assurance signoff.
CR :emoji:
QA :emoji:

# Mark a pull as blocked and in need of development work.
dev_block :emoji:
un_dev_block :emoji:

# Mark a pull as blocked on deployment once all signoff requirements are met.
deploy_block :emoji:
un_deploy_block :emoji:
```

However, signatures can be also specified by a regular expression.

If your team's convention is to say `LGTM :code:` or `Tested <QA>`, you can
specify the `QA` and `CR` signatures to be

```js
// From config.js
{
   name: 'CR',
   regex: /\bLGTM :code:\b/i
},
{
   name: 'QA',
   regex: /\bTested <QA>\b/i
}
```

## License

Pulldasher is released under the [MIT License](LICENSE/).

## Developing Pulldasher

### React Frontend

The frontend lives in `frontend-v2/` (see its README). From the repo root:

- Hack on just the UI, no DB needed: `npm run frontend:dummy`, then open the
  Vite dev server it prints (a synthetic board, no backend).
- Hack on the frontend against a live backend: `npm run frontend:dev` (proxies
  `/token`, the socket, and `/stats-history` to a local `npm start`).
