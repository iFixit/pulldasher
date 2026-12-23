var port = process.env.PORT || 3000;

// Support text emojis and all unicode emojis / symbols (as of Dec 2018)
// See: https://www.regextester.com/106421
var emoji =
   '(\u00a9|\u00ae|[\u2000-\u3300]|\ud83c[\ud000-\udfff]|\ud83d[\ud000-\udfff]|\ud83e[\ud000-\udfff])';
var emojiText = ':[^\n:]+:';
var signature = '(' + emojiText + '|' + emoji + ')';

module.exports = {
   // This is the title of the window & navbar heading
   title: 'Pulldasher',

   // This is the port Pulldasher will run on. If you want to have multiple
   // instances of Pulldasher running on the same server, just assign them
   // different ports.
   port: port,

   // The use of the Github API in Pulldasher is slightly unconventional.
   // Rather than using a token for the currently-logged-in user to access the
   // API, we use one token belonging to the organization for everyone. This is
   // driven by Pulldasher's back-end/front-end separation. Because the backend
   // has to be able to access the API even when no one is logged into the front
   // end, it can't use the users' tokens. The user logins are used only for
   // determining permissions and the active user.
   //
   // To use Pulldasher, you'll need to set up the following on GitHub:
   // 1. A GitHub OAuth Application for your organization (see Settings > OAuth
   // applications on GitHub)
   //   - The homepage URL will be the URL at which Pulldasher is available on
   //     your machine
   //   - The authorization callback URL will be the URL below under
   //     callbackURL.
   // 2. An API token that has access to the repo you're going to track (see
   // Settings > Personal access tokens on GitHub)
   // 3. A GitHub webhook on the repo you want to monitor (Settings (on the
   //    repo) > Webhooks > Add webhook)
   //   - The Payload URL should be the externally-visible URL of the Pulldasher
   //     instance with '/hooks/main' appended. Do NOT put the secret in the URL.
   //   - Set the webhook's Secret field to `hook_secret` below. GitHub then
   //     signs every delivery (X-Hub-Signature-256), which Pulldasher verifies.
   //   - Content type should be `application/x-www-form-urlencoded`
   //   - Choose to be sent individual events, and then check the Issue comments,
   //     Issues, Pull requests, Pull request reviews, Pull request review
   //     comments, Pushes, and Statuses boxes
   github: {
      // Get this from the GitHub application setup page.
      clientId: 'your github application client id',
      secret: 'your github appliction secret',
      // Where GitHub will send the user's browser after authentication.
      callbackURL: 'http://localhost:' + port + '/auth/github/callback',
      // An API token for the backend to make API requests with.
      token: 'oauth api token for server-side api calls',
      // How much of the token's hourly GitHub API quota to reserve for live
      // webhook/socket traffic. Bulk backfills (bin/refresh-*) pace themselves to
      // stay above this floor and pause when remaining quota hits it, so a large
      // backfill never starves normal operation. Defaults to 1000 if omitted.
      // Pull backfills and "Refresh all" read pulls over GraphQL, whose points
      // are a separate hourly budget; the same floor applies to it.
      bulkReserve: 1000,
      // How many pulls one GraphQL query reads in a pull backfill (about 20
      // points per 25 pulls). Defaults to 25.
      // graphqlBatchSize: 25,
      // This will need to be the same secret you use on the Webhooks page for
      // the repo Pulldasher is going to monitor.
      hook_secret: 'a long random string, also entered as the Secret on the GitHub webhook',
      // TEMPORARY migration fallback: also accept webhooks authenticated by
      // `?secret=<hook_secret>` in the URL (the old scheme) when they carry no
      // signature. Leave false; enable only while moving webhooks to signed
      // deliveries, then set back to false.
      allowQuerySecret: false,
      // Limit access to specific users or teams.
      requireOrg: 'Limit access to users belonging to this github organization',
      requireTeam:
         "[Optional] Limit access to users belonging to this team name within the above github organization, uses the slug version of the team name, i.e. 'some-team' from @SomeOrg/some-team",
   },
   session: {
      secret: 'secret for signing session cookies',
   },

   // Read-only keys for /api/v1, for a job with no person's token (the
   // labeling job sends one as its Bearer value): the SHA-256 hex digest of
   // each key, never the key (printf %s "$KEY" | sha256sum). A key reads
   // (GET) and never writes.
   apiReadKeys: [],

   // When true (default), GitHub PR reviews with state APPROVED count as CR
   // signoffs without requiring a CR :emoji: tag in the review body.
   useGithubApprovalForCr: true,

   // List of repositories for pulldasher to watch.
   repos: [
      // Just listing the repo as a string indicates pulldasher should consider
      // CI passing if all the statuses that exist are passing and that there
      // is at least one.
      'owner/repo',
      // Listing them like this allows being more explicit with the commit
      // statuses
      {
         name: 'owner/otherRepo',
         requiredStatuses: ['tests', 'build', 'codeClimate'],
         ignoredStatuses: ['coverage'],
         // Hides pulls on this repo on page load, users can unhide them with the repo filter
         hideByDefault: true,
      },
   ],

   // Repos whose deploy the Merged tab follows, by the git tag the deploy
   // tooling moves to what's live (iFixit/ifixit's `cap deploy` pushes
   // `last-deploy`; `cap deploy:lock` pushes `deploy-locked`). A merge into
   // `branch` the tag already has is deployed; one since is waiting, or locked
   // while the lock tag exists. Two GitHub reads per repo every two minutes
   // while someone looks. Omit a repo (or the whole block) and its merges
   // show no stage. tag defaults to last-deploy, branch to master; lockTag to
   // none.
   //
   // A repo that deploys from GitHub Actions on every push to `branch` names
   // its deploy workflows instead (by file name or by workflow name): a merge
   // is deploying while one of those runs on its commit, deployed once it (or
   // a later run of it) succeeds, failed if it failed, and live when none ran
   // for it (code that runs straight from the branch). One canceled with none
   // since shows no stage. Two GitHub reads per
   // repo every two minutes, as above (the token needs Actions read access).
   deploys: {
      'owner/repo': { tag: 'last-deploy', lockTag: 'deploy-locked', branch: 'master' },
      'owner/tools': { workflows: ['web-deploy.yml', 'Script deploy'], branch: 'main' },
   },

   // Deployment config that used to live in the frontend's static config.json;
   // it now lives here (the one source) and is delivered to the board over the
   // socket, and read by the /api/v1 endpoint. Both are optional.
   //
   // Bot logins beyond the `[bot]` suffix GitHub Apps carry (so pulldasher can
   // fold/skip their PRs). Omit or [] for suffix-only detection. ifixit-systems
   // is our dependency-bumper and AI-agent account; Copilot is GitHub's coding
   // agent (type Bot, no [bot] suffix). claude[bot] and the other suffixed apps
   // are already detected without listing.
   bots: ['renovate-bot', 'ifixit-systems', 'Copilot'],
   // Label title -> review-weight bucket (XS|S|M|L|XL). A PR carrying one of
   // these labels takes that weight instead of the diff-size guess, so an auto
   // weight label (and any manual override) drives the board and the API. Omit
   // or {} to fall back to the size heuristic.
   weightLabels: {
      'size: XS': 'XS',
      'size: S': 'S',
      'size: M': 'M',
      'size: L': 'L',
      'size: XL': 'XL',
   },

   // Projects (optional; leave it out and the Projects tab stays hidden). A PR
   // joins a project through one label, `<labelPrefix><slug>`, for example
   // `P-workbench`. A project's record is the issue in `repo` carrying
   // that same label (without `repo`, names come from labels): the title is its name, the
   // assignee its lead, the milestone and its due date the rough target,
   // `parent:<slug>` labels its parents (any number), and an `ongoing` label
   // marks work with no end. Its Start date, Target date and Priority issue
   // fields show too, the Target date ahead of the milestone; `github.token`
   // above reads them over GraphQL. Closing the issue as completed means
   // done; as not planned, dropped or merged into another. An issue with the
   // label in any other repo is work inside the project and never renames
   // it. The server only reads these; something else writes them, and
   // bin/sync-issue-fields can copy each plan into its issue's fields. `repo`
   // is optional; give it the same webhook as a tracked repo, and send Issues
   // events in both. Keep label names to 32 characters with no spaces: that's
   // what the label table and the filter box hold. A PR also joins a project
   // when its body links one of the project's issues ("Parts of #N").
   projects: {
      repo: 'owner/projects',
      labelPrefix: 'P-',
      // The team's day, for "past its end", "today" and the weekly calls, so
      // the board and /api/v1 agree whoever reads them. Defaults to
      // America/Los_Angeles.
      timeZone: 'America/Los_Angeles',
      // Team name -> the GitHub logins on it. The Projects tab splits people
      // into these teams; anyone who opens PRs without being listed here
      // counts as a non-developer.
      developerTeams: {
         Store: ['login1', 'login2'],
      },
      // Repos whose projects are Not tracked until someone files them in an
      // initiative: a project whose every labeled PR is in one of these
      // leaves Decide, the counts and capacity. One PR in another repo ends
      // it. Omit or [] for none.
      // untrackedRepos: ['owner/ops'], // or just 'ops'
      // Pulldasher makes the roadmap calls that only say what already
      // happened: a plan picked up again by a new PR, put down after
      // idleDays with no PR opened, merged or pushed, finished when its
      // issues close or its hard end passes with nothing open, a plan for a
      // project with 3 or more PRs and none, and a lead for a plan with
      // none (its issue's assignee, else its busiest author lately). Each
      // is recorded as 'pulldasher' with why, and a person's change always
      // wins. Off unless true: deploy, run bin/auto-calls on the server to
      // see what it would do, then set it true. Off, Decide asks them.
      autoCalls: false,
      idleDays: 28,
      // Days a PR the labeling job filed waits before it counts toward
      // picking a plan up or making a new one: the job re-sorts its own
      // filings, so a fresh one is still a guess. A person's label counts
      // at once.
      settleDays: 3,
      // When a script added project labels with a person's token: a label
      // `actor` added between `from` and `to` (ISO times, UTC) counts as the
      // labeling job's, not theirs: in /api/v1/projects `examples`, and it
      // waits `settleDays` before counting toward an automatic call.
      machineLabelRuns: [
         { actor: 'jarstelfox', from: '2026-09-30T06:57:00Z', to: '2026-09-30T07:00:00Z' },
         { actor: 'jarstelfox', from: '2026-10-10T07:55:00Z', to: '2026-10-10T08:05:00Z' },
         { actor: 'jarstelfox', from: '2026-10-10T18:14:00Z', to: '2026-10-10T18:51:00Z' },
         { actor: 'jarstelfox', from: '2026-10-10T19:28:00Z', to: '2026-10-10T19:41:00Z' },
         { actor: 'jarstelfox', from: '2026-10-10T22:50:00Z', to: '2026-10-11T00:11:00Z' },
         { actor: 'jarstelfox', from: '2026-10-11T02:35:00Z', to: '2026-10-11T03:10:00Z' },
         { actor: 'jarstelfox', from: '2026-10-13T22:23:00Z', to: '2026-10-13T22:59:00Z' },
         { actor: 'jarstelfox', from: '2026-10-13T23:32:00Z', to: '2026-10-13T23:42:00Z' },
      ],
   },

   // The usual MySQL stuff. Like every other MySQL webapp, basically.
   // You will need to source the `schema.sql` file in the database to create
   // all the tables that Pulldasher expects.
   mysql: {
      host: 'mysql remote host URL',
      db: 'database name',
      user: 'username',
      pass: 'password',
   },
   // The tags Pulldasher uses to determine how many CR and QA are required for
   // a given pull. The names are currently non-negotiable as far as the
   // frontend is concerned, but the regex may be changed to your heart's
   // content.
   body_tags: [
      {
         name: 'cr_req',
         regex: /\bcr_req ([0-9]+)\b/i,
         // one CR by default, matching prod/dev config.js; a PR sets its own
         // cr_req N in the body to require more (or 0 to waive review)
         default: 1,
      },
      {
         name: 'qa_req',
         regex: /\bqa_req ([0-9]+)\b/i,
         default: 1,
      },
      {
         name: 'closes',
         regex: /\b(?:close(?:s|d)?|fix(?:es|ed)?|resolve(?:s|d)?) #([0-9]+)\b/i,
         default: null,
      },
      {
         name: 'connects',
         regex: /\b(?:connect(?:s|ed)? to|connects) #([0-9]+)\b/i,
         default: null,
      },
   ],
   // Tags which indicate a comment is significant and should be parsed.
   // The regex may be customized to change the tag used in GitHub.
   tags: [
      {
         name: 'dev_block',
         // This regex supports thins like :smile: as well as the actual
         // unicode representation of emoticons. Mainly added because github
         // started making their autocompletor inject actual unicode emojis
         // in the text.
         regex: new RegExp('\\bdev_block ' + signature, 'i'),
      },
      {
         name: 'un_dev_block',
         regex: new RegExp('\\bun_dev_block ' + signature, 'i'),
      },
      {
         name: 'deploy_block',
         regex: new RegExp('\\bdeploy_block ' + signature, 'i'),
      },
      {
         name: 'un_deploy_block',
         regex: new RegExp('\\bun_deploy_block ' + signature, 'i'),
      },
      {
         name: 'QA',
         regex: new RegExp('\\bQA ' + signature, 'i'),
      },
      {
         name: 'CR',
         regex: new RegExp('\\bCR ' + signature, 'i'),
      },
   ],

   /**
    * This is a list of objects describing labels on issues which should be
    * converted to properties on the issue. Note that if more than one label
    * matches the regex, only one will appear in the property.
    */
   labels: [
      {
         name: 'difficulty',
         regex: /^size: [0-9]+$/,
         // Take in a string (or null, when a label is deleted), returns the
         // new value to be stored: issue[name] = process(label)
         process: function (label) {
            var match = label ? label.match(/[0-9]+/) : null;
            return match ? parseInt(match[0], 10) : null;
         },
      },
   ],

   // Where to store the PID of the pulldasher process when run.
   pidFile: '/var/run/pulldasher.pid',
   // Setting this to true prints more debugging information.
   debug: true,
   // The time in ms before an unauthenticated websocket connection times out.
   unauthenticated_timeout: 10 * 1000,
   // The time in ms before an authentication token times out.
   token_timeout: 100 * 1000,
};
