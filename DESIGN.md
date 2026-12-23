# Pulldasher — Design System (frontend-v2)

The visual system as implemented, plus the reasoning that produced it. Token
values live in `frontend-v2/src/styles.css` (`:root` light, `.dark`) — this
file records the *rules*; the CSS records the *numbers*. Most of these rules
were reached by iterating with the product owner against the live dummy board
(July 2026); the "why" notes are load-bearing — don't undo a rule without
rereading its why.

## The one color rule

**Color means "look here"; no color means "nothing to see."** A fully quiet
row — outlined marks, no bar, faint strip — is a healthy PR that needs
nothing.

Hierarchy (one hue = one meaning, board-wide):

| Color | Meaning | Notes |
|---|---|---|
| red `--bad` | broken (CI failure) | rare by design; never on healthy rows |
| amber `--warn` | you/someone owes something (lapsed stamp, aging, blocks) | the action color |
| green `--ok` | quiet confirmation (live stamp, CI green on hover) | tuned *calmest* of the three |
| brand blue | yours / interactive (your-move headers, links, fresh) | never decorative |
| violet `--violet` | QA as a *category* (status-filter dots, QA leaderboard) | chrome only — never on a row; rows encode QA via pips + position |
| slate `--slate` | in-progress / neutral pending (CI running) | deliberately hue-less-feeling: pending is not a call to action |
| ink ramp | everything else | |

Why: an audit measured green carrying 7 meanings and red shipping *more
saturated than the brand accent* — hue overload is why "the colors weren't
obvious." Tokens are deliberately tempered (chroma below brand); dark-mode
values are re-derived, not brightened (the old dark amber was highlighter
yellow at 84% lightness).

**One owed call, one amber mark per view.** Amber goes on the one word
that names what someone owes (an update due, a plan past its end, an at
risk or off track health word, a call Decide asks for); the facts behind
it (dates, targets, counts, durations) stay ink. A 2026-10 review counted
one Decide call drawn as 0, 1, 2 and 5 amber marks on four views, and at
100 projects amber sat on most rows, so it stopped meaning "look here."
On Decide, a row's question ("New end?") is its one amber mark, and the
facts above it stay ink. Counts are never amber, however urgent what they
count: a tile that counts what's owed puts the amber on its word.

**Never a background wash for state.** A filled color area out-competes
titles at any opacity — salience is form, not volume. Three progressively
softer washes all failed before this became a rule: put the signal on the
smallest fact-bearing element and change its *form*.

## The encoding ladder

Prefer the highest rung that can carry the meaning:

1. **Position/structure** — cards group under one-word section headers
   (`rowWord` in `model/actions.ts`): RE-STAMP, REVIEW, AWAITING RE-CR…
   Position is preattentive; this deleted per-card status badges entirely.
2. **Form** — solid vs outlined vs empty on the same mark.
3. **Glyph** — universally-read symbols only; never an invented code.
4. **Color** — as a modifier on the above, per the table.

Cards are badge-less: `avatar · title · repo# · age · flags | rail`. The
repo#number is the one door into the *full-state* popover (state sentence,
your move, sign-off names, CI word, branch, claim/rotation). The verb lives
in the section header, not on the card.

**Topical doors, not one mega-popover.** Each rail mark opens its own
detail popover scoped to that mark: the CI bar → the per-check list, the
CR/QA pips → per-signer names and times, the weight letter → the exact +/−
diff, the age line → opened/last-activity. Detail lives one hover from the
mark that hints at it; the repo# door summarizes all of it in prose. This
split is deliberate — merging every
fact into one popover would bury the answer to the question the user's
cursor is already pointing at.

**Closed rows are receipts, and there is exactly one closed anatomy**
(`ClosedRow`): merged/closed badge (its own popover door — a closed pull's
only remaining fact is when it landed) · avatar · title · repo# · age. No
rail — nothing is left to act on. A lens may add one fact at the right edge
(`aside`, the Merged tab's deploy stage), which moves under the title on a
phone. Every lens that shows closed pulls renders
this component; never a second hand-rolled closed card.

**Every card that shows a PR is a board row** — fold contents, popover
previews, any future one-off surface. Same element order, same marks, same
doors. A context may *add* (a "why this one" footnote, claim buttons) but
never reorder or restate — inline status text on a card is always a
regression.

**A button that acts on a list acts on the list the user sees — and once
they fully agree, the button is redundant.** The retired "Deal me one"
feature walked the whole arc: first its hidden ranking diverged from the
queue's (a least-surprise bug), so the queue adopted the deal's exact
score; then the button could only ever hand you the top visible card of
the lane directly under it, so it was removed entirely. The rule that
remains: a ranked lane IS the recommendation — put pick logic in the
lane's ordering and explain it behind the sub-line, never inside a control
with its own private order.

**Workflow verbs are first-class — and own no geometry.** Claim and
Snooze are the board's two gestures; the rail's right edge is the
board's strongest column (the age numeral caps it) and belongs to DATA
alone. So the verbs float just left of the rail, fading in on row hover
or focus — opacity only, the board's one reveal mechanism; motion stays
reserved for state changes — on a muted backdrop that keeps them legible
over the meta text beneath. Nothing is reserved, nothing shifts, every
fact column stays flush. Pointer-events follow the fade, so an invisible
word can never steal a click. Claim and Release wear brand (the
invitation and its undo); Snooze, ink. Each chip follows ONE rule: it
STANDS when it records a choice you made — a claimed row always shows
"Release", a snoozed row always shows "Unsnooze", in place, no hover —
and reveals on approach when it merely OFFERS one ("Claim", "Snooze").
The state and its exit are the same pixel: no state glyph (the hand
icon was retired outright), no meta flag restating it (tried and cut —
the standing chip already IS the record). If both states are yours,
both chips stand. Touch has no hover: offers live in the kebab there,
labeled and carrying the same toggled words; standing exits remain
visible everywhere. A verb renders only where it acts (Snooze on
Review alone); utilities stay in the kebab at every width, verbs atop
its menu. Failure modes this design retires, in order tried: four
identical icons (equal salience, unequal decisions); sixty standing
words down a lane (texture where quiet belongs); and a reserved
invisible slot at the row's end (it pushed the age column off the right
edge and paid dead space for words that weren't there — a place is only
worth standing if something visible stands in it).

**Work-in-progress lives inline, not in a popover.** A popover is for
glancing (state detail, signatures, rankings) and rightly dies on any
outside click. Anything the user is mid-way through renders in the board's
own flow, full-width so rows keep the rail geometry, dismissed only
explicitly. (The retired deal feature learned this the hard way: its
popover era dismissed a commitment-in-progress on any stray click.)

**Ranked lanes explain themselves in three quiet layers**: the sub-line
says the ordering in one plain sentence (and is itself the hover-door to
the full story — existing text becomes interactive, no info-icon chrome),
at most one visible per pane, and only where a threshold or an unclear
inclusion changes what you see (Decide's sections have none: each carries
its rule in its header's hover);
each card's state popover carries a "why it's up next" line; and every
fold's label glosses what lands in it on hover. If a user has to ask why
a card is where it is, one of these layers is missing.

## Identity vs standing

**The silhouette and the corner mark** — the author-identity system, two
channels and no ring:

- **Shape answers person-or-machine.** People are circles; bots (a
  `[bot]` login or config.json's `bots` list) are rounded-square tiles,
  the app-icon idiom Slack and GitHub already taught. No glyph, no hue:
  the outline is the whole mark, so it reads at 16px and in peripheral
  vision.
- **The bottom-right corner answers what-this-person-is-to-you, in one
  of two glyphs.** A small (9px) filled brand heart on a teammate —
  someone on one of your rosters; on your own avatar, a larger
  (13px/11px) brand star seated ON the rim with a transparent bite
  masked out of the face — your silhouette is visibly broken, so your
  rows are findable by *form* before the star even resolves. The star
  means exactly one thing now: you. You are the vocabulary's largest
  case, escalated by size and a broken outline, never by fill. The bite
  is a mask, not a painted stroke, so it stays correct over any row
  background (hover, fresh flash).
- Static always: identity, not state. Never animates.
- **The controls are retired, not just renamed.** There is no more
  "starred repo" or "starred person" toggle: repo relevance is inferred
  from the current board (repos you've authored or stamped on), and
  roster membership is edited only on the Team lens, not from a row or
  filter-row button.

Rejected on the way here, in order: the plain brand ring (selection
halo), a corner dot (online presence), a brand repo#number (reads as a
link), v1's full star-substitution coin (loses the face),
star-badge-riding-ring (two marks negotiating one corner), and the
seated-star seal itself — a parted ring with the star in the opening —
which shipped, then died on the owner's read ("I don't like the seal at
all"): even parted, ring-ness reads as chrome around the face rather
than a mark of it. From the 20-concept sweep that followed, the
runner-ups were a pure size bump (your face ~5px larger; zero new
vocabulary but marginal in far periphery) and a brand mat behind your
avatar (unmissable but the board's first filled color area on rows).
The corner-bot-glyph variant of full unification lost to the square
silhouette: a 9px machine glyph needs bespoke drawing to survive
rasterization, and shape gets the same distinction free.


A mark has two layers: the **glyph names what it is; the treatment names its
condition.** Encode state transitions by modifying a dimension of the
existing mark, not by swapping symbols:

- sign-off stamp: **solid ✓ disc** = stands · **outlined ✓** = approved once,
  a push lapsed it · **empty ring** = never approved. (Rejected on concept:
  ↻ read as *loading*, ⊘ read as *cancelled* — symbols carry categorical
  connotations; match the category, not the vibe.)

## The rail's shape taxonomy

One shape family per metric — a second circle would read as an unlabeled
member of the sign-off family (it did, when weight was a dot):

| Shape | Metric | Behavior |
|---|---|---|
| circle marks (14px SVG masks, `.pip` for humans; `.ci-ring`/`.ci-disc` for CI) | CI/CR/QA sign-off | ONE geometry for all three reviewers, but **check glyphs are reserved for humans**: CR/QA pips carry the ✓ (solid stands, outlined lapsed, empty needed); CI is a glyphless circle — the machine's mark (2026-07: the knocked-out ✗ disc was retired as louder than any human mark; mass and color carry the alarm now). CI's three standings, all animated with purpose: a **red ring with a center dot** = failing (always binary — a 1-of-25 failure must read as loudly as 25-of-25, so the fraction lives in the popover, never the mark; it lands once with a 320ms scale-settle, then holds still — an alarm that keeps moving is a nag. A solid red disc was tried and cut as a blob: the dot is the smallest mass that still says alarm, hollow like the rest of the machine family, and a form apart from the green passed ring, not just a hue); a **slate ring sweeping clockwise** = running, the sweep being the completed share of checks (breathing at 2.4s so a live run reads as alive; `--sweep` is a registered `@property` so share changes glide); a **closed green ring** revealed on row hover = passed (invisible at rest — no news is good news). It does not draw itself on reveal: **animation is reserved for state CHANGES** (a share advancing, a failure landing), and hovering isn't a change — a draw-on-hover was tried and cut for exactly this reason. Reduced motion: no breathe, no land. All 14px. **The 18px alarm tier is retired**: it earned its size when the rail was crowded with the weight ruler; in the quiet single-line rail, red-as-the-only-red-mark is already the loudest thing on the rail. In wrapped narrow rails (≤520px containers) the quiet/no-check CI slot collapses instead of reserving a hole — cross-row alignment only exists in wide lanes |
| quiet text letter (11px, same fixed slot as the CI/CR/QA label) | review weight | XS/S/M/L/XL — never a "?": the server guarantees diff stats on every open pull (a list item arriving without them gets the full pull fetched), so the unknown-size state was removed outright. Not its own shape at all, deliberately: it rides inside the CR cluster (`CR` label · weight letter · pips) instead of inventing a fourth family or drawing a ratio strip. A prior 4px fill-doubles-per-class strip under the whole sign-off row was retired (2026-07): the owner found it visually loud and it only ever said what a letter already says. Same popover survives the move — the effort word, the exact +/− diff, and the "Filter to X PRs" action |
| the row's baseline (2px hairline, bottom edge) | age / starvation | **gated, not always-on**: nothing below the aging threshold, then a grey hairline — a deepened stretch of the divider the row already has, never a drawn bar. **Relative, not thresholded**: the board's longest-open pull sets the full track and the deepest tint (ultra-light grey → the full border color, deliberately no darker than the row dividers it extends); every other row is a fraction of the oldest, on a square-root curve so the actionable young/mid range stays legible even when one ancient PR sets the top (age doesn't feel linear — 2→5 days reads big, 60→63 as nothing). **Grey only** — the amber version was disruptive and a red plateau before it read as "broken" everywhere; age is a quiet fact, urgency lives in the queue's ranking and the numeral's font weight. The quiet day count floats right in the meta line, capping the track. **The line is also a door** (2026-07): a taller invisible hit strip (10px, sized to the line's own drawn fraction, not the full row) makes a thin target hoverable without pixel-hunting; hover or focus grows the line to an 8px band and opens the same age popover the numeral shows (opened X ago, last activity Y ago, the relative-to-the-oldest line) — one popover body, two doors, so they can't drift apart |

The rail is one instrument, one line: `CI` then the `CR` cluster (label,
weight letter, sign-off pips) then the `QA` cluster (label, pips). Age
lives on the row's own bottom edge, not in the rail — the track is a line
the row already had, now a hover door in its own right. When a signal moves
onto a better mark, remove it from the old one in the same change, or the
card gets louder instead of clearer.

Marks are drawn as SVG masks / CSS geometry, never font glyphs — a text ✓
at 10px is at the mercy of the platform rasterizer (a struck-through ✓ was
conceptually perfect and rendered as a blob).

**Salience is relative to its era.** A mark's loudness is set by its
neighbors, not by its own pixels: the 18px CI alarm was right next to a
112px ruler and shouting once the ruler died. After removing or quieting
anything in a region, re-audit what now reads loudest there — escalations
earned in a crowded layout rarely survive a quiet one.

**A boolean alarm is never a proportion.** Encoding "broken" as a share
(a red arc sized failing/total) makes one failure out of 25 a 4% sliver —
invisible for the state that most needs seeing. Alarms are binary at full
strength; continuous encodings (the CI progress ring's sweep, the age
line's length) are reserved for facts that are genuinely continuous. The
counts live in the popover.

**One mark can also carry a relation's two standings.** The stack
connector's full elbow means "child of the row above"; the same line
truncated to an 8px stub means "child of something that isn't here." When
a relationship's other end may be off-screen, truncate the mark rather
than inventing a second vocabulary — the full form teaches the stub.

### Icons

One family: every icon on the board renders through `lucide-react` (ISC,
per-icon imports so tree-shaking holds) via the single wrapper in
`components/Icon.tsx` — 14px for inline/action marks, 16px for header chrome,
lucide's own stroke weight never overridden (a second weight would be a second
family). A 2026-07 icon audit found four different coordinate grids, fill and
stroke mixed on what should've been one glyph language, and a dozen
platform-rendered text glyphs standing in for marks (★/☆, ▸/▾, ✕, ◆) — all
retired in the same pass. **Text glyphs are banned for marks app-wide now**,
not just on the rail; if a mark needs a new glyph, it comes from lucide.

Two things stay outside that family on purpose: the rail's CI/CR/QA pips
(`.pip`, above) are CSS masks, not lucide imports — one shape family, sized
and animated in ways an icon library's fixed viewBox can't do, and the
doctrine that governs them predates this pass and isn't part of it. The
`EmptyState` animated draw-check (bits.tsx) is a sanctioned hand-drawn
set-piece: it already speaks lucide's own stroke-and-round-cap language, and
its one-shot draw-on animation is bespoke to this exact SVG, not a lucide
icon with a class bolted on.

## Layout invariants

- The metric rail is a vertically-centered right column on wide rows
  (mail-client anatomy); in narrow columns (≤520px container query) it wraps
  to a full-width line, chips flowing left.
- Fixed-width slots keep rail columns aligned down a list; empty states
  render invisible placeholders, not nothing.
- Nothing truncates except the wait-word popover source text; density comes
  from geometry (compact mode), never from hiding text.
- Ratio marks need a **fixed extent**: a track that stretches with its cell
  makes fractions incomparable across rows.
- **Counts are always quiet**: `tabular-nums` in the surrounding text color,
  never bold ink — a count is a fact, not an alert. (Fold counts once shipped
  bold and read as more urgent than the lane titles above them.)
- **One header system, three tiers**, each defined once: `BoardColumn`
  (collapsible column panel) > `GroupHeader` (sticky lane title) >
  `Fold` (the board's ONE subsection: a collapsible eyebrow band).
  Every subdivision below a lane title is a Fold — word groups inside
  "Waiting on you", the rest-of-the-board ledger, a person's other PRs,
  Ci's per-check bands. The former fourth tier (non-folding word
  sub-headers vs chevron-and-dot disclosure rows) merged into it: two
  grouping languages on one board meant the reader learned both.
  `eyebrowText` (exported from Lane.tsx) is the band's type treatment;
  band labels outside a Fold ("Pick up next", "Check health") share the
  constant, never a hand-rolled copy.
- **The Fold contract**: label speaks the row-word vocabulary (brand for
  a do-word — the next step is yours; muted for everything that waits),
  `· count` after it, a 12px chevron as the one disclosure affordance,
  no status dot (the rows inside carry their own pips — a second color
  code on the band was redundant weight). Clicking anywhere on the band
  toggles, including the label; hovering the label opens its
  one-sentence gloss. A screen reader hears the gloss with the band
  (`aria-describedby`), and the hover target is not a second focus
  stop. Primary lanes greet you with groups open; ledger
  groups rest closed, so a quiet stack of bands reads as a table of
  contents. An explicit open/closed choice is remembered per fold id.

- **Focus is a solid 2px brand ring**, at least 3:1 against both themes'
  surfaces (the old 50% gray glow measured about 1.5:1, and on a text
  button it was the only sign of focus). A full-width band (a `summary`
  in a clipped card) draws it inside its own edge. Never suppress it.
- **Global element rules live in CSS layers** (`@layer base`, `@layer
  components`), so a utility on the element wins: unlayered, the pointer
  cursor beat the roadmap bars' `cursor-grab`, and `.hit`'s `position:
  relative` pulled a corner Close back into the flow.

## The Projects tab

- **Every view counts every PR, whatever the filter bar narrows**, so the
  tab hides the bar's filters (the PR search stays). A project whose PRs
  are filtered out would otherwise look quiet or finished, and one click on
  a face (which set an author filter) dropped "in progress" from 11
  projects to 1.
- **A person clicked anywhere in Projects opens People with them
  picked.** It never leaves the tab or sets a filter.
- **A view's picks stay with it.** Switching views clears the old view's
  sort, team, person, week, narrowing, grouping and Show choice, so one
  view never quietly narrows the next; the date range, the find and the
  roadmap's window and zoom carry over, each shown where it applies. The view switcher
  is a tab list drawn like the app's lens tabs (it goes somewhere; a pill
  segmented control is for a choice within a view): arrows move focus,
  Enter switches, and Decide's count rides as a corner badge so it can't
  widen the strip.
- **One word per shared fact, kept in `model/words.ts`** ("No plan",
  "Update due", "3 weeks past its end", "42 days" in a sentence and "42d"
  in a cell). A new shared fact gets its word there first. "In progress"
  is only ever a plan's status; projects with PRs moving are "being worked
  on", and every count of them names its window ("this week", "in the last
  14 days"), since the same word over two windows gave two numbers.
- **Text buttons and fact links have one look each** (`components/bits.tsx`).
  `TextButton` is an action said in words (Undo, Try again, Copy as text) in
  brand, or a step back (Cancel, Close) in quiet ink. `FactLink` is a fact
  that goes somewhere when clicked (a count that jumps to its rows, a lead,
  a plan): ink with a quiet underline, since it isn't an action.
- **j and k move between a list's rows** wherever a list is long enough to
  triage (`components/useRowKeys.ts`), opening a "+ N more" on the way past
  so every row is reachable, the way they move between PRs on the board.
  They land on a row's first target that can be pressed; a target that's
  off (an answer waiting on its chooser) gives way to the row's first
  control that isn't a field (its name: j typed in a select picks an
  option), and a row with nowhere to land is stepped past, so j and k reach
  every row from every row.
- **One filled button, one failure line.** `PrimaryButton` ends a form;
  a failed load is `LoadFailed` (grey, with Try again: nobody owes a
  failed fetch, so never amber, and red stays CI's); a save confirms in
  place, where the click was.
- **People is the tab's one person table**, and every column on it follows
  the picked range. One header serves every team's fold and sticks, so a
  person clicked anywhere lands on labeled numbers; changing the range
  keeps the old numbers up, dimmed, until the new ones arrive. Its columns
  answer who has too much on: "Wrote on" (projects they wrote PRs for) with
  "Reviewed on" beside it, the same two words and counts as Look back's;
  Open, Opened, Merged and On non-developers' PRs sit in the opened row (a
  moved column rejoins the header while the list sorts by it). Overload
  says so in words, "overloaded" inline after the name in amber, the count
  in ink. It counts only the projects someone wrote PRs for, never ones they
  only reviewed (a reviewer is spread by the job), and the sub-line says so
  ("4 or more projects they wrote for is overloaded"): a column that counted
  both sat under a line about one and read as a contradiction. When more
  than a quarter of people would cross the line it singles out nobody (a
  flag on 8 of 23 meant nothing), but never reads as nobody crossing: the
  tile says "None singled out" with the count as its note ("6 of 23 wrote
  for 4 or more") and sorts the list by Wrote on, and the narrowed list says
  the same sentence. The Overview's Overloaded tile keeps its window in its
  note ("last 14 days: djmetzle, kwiens and 2 more"), as every tile in that
  row does, and opens People on the same 14 days; the Stamps tile's note is
  the short mark ("+47"), the sentence in its hover. With no teams set up the
  fold reads "Everyone", not "Non-developers", and hovers say "People", not
  "Developers".
- **The Overview opens on what's owed**: rows Decide asks about first, in
  Decide's own order, then updates owed, then the rest, so its top rows and
  Decide's list can't disagree. Its first tab counts projects being worked
  on in the last 14 days, plus asked parked or finished work whose PRs
  still move, and names the stalled ones inside it ("Being worked on · 43
  (13 stalled)"), so it and the Stalled tile agree on sight. A tile or chart pick that narrows the list is a toggle,
  outlined like the chip it puts in the list's sticky bar; letting it go
  returns to that tab. The column names stay in view as the rows scroll.
- **A project's page answers in place.** Decide's call strip sits under
  its "Decide asks" line; each PR count says where those PRs are on the
  page and opens them; its range numbers are one sentence under the
  backlog chart, not tiles that open nothing; and its finish forecast
  comes from issues closed and added, or there's none. Under 3 closes and
  adds together in four weeks it only counts ("1 closed, 1 added in four
  weeks"): a pace from one of each read as a verdict. The flag for a
  single author says "one author" ("One author: timothyasp · 6 PRs in the
  last 14 days"), since the People column beside it shows reviewers too.
  A PR someone commented on without a stamp says "mlahargou is looking at
  it", a sentence like its siblings ("is testing it"). The Plan's reason
  is the short form ("PRs open since Jul 31."), since Status already says
  "No plan".
- **Keeping it current costs nobody a visit.** The people who keep Projects
  current are the developers and leads shipping the PRs, and other project
  tools were dropped for the upkeep they asked. So what can be read off PRs,
  labels, issue links and activity is filled in, with Undo, before anyone is
  asked for it:
  - **A PR counts where it links.** Its project is its label (not the
    one-offs label), else the project whose issue it links (a closing
    reference or "Parts of #N"), else none, by one rule on every view and the
    server. Of 298 merged PRs, 54% linked an issue and 2% carried a project
    label. One that links two projects' issues counts under the first and
    shows in "In two projects".
  - **A draft isn't work yet: never counted, always one click away in a
    closed fold.** Draft PRs are common and mostly a prompt, so no number
    on the tab or the API takes one (open counts, live vs quiet, idle days,
    people, flags, health, Decide, the window, who is on what): a project
    with only drafts is quiet. Each one waits in a closed "Drafts, not
    counted" fold where someone would look: at the end of its project's
    PRs, in its project's row, in its author's row on People, and under
    the Overview's PRs outside projects for the rest. Under an issue it
    stays where it is, saying "a draft, not counted", out of the issue's
    numbers. Where a line says nothing is open, it names the drafts ("None
    open", then "2 drafts, not counted"), so nobody reads it as nothing.
  - **Issues join by their links.** An issue a project's PRs link joins it,
    its line saying "linked by PR #N", with a Remove that sticks. It's one
    hop, from an issue the project has by label, by hand or as its own, so a
    shared epic can't pull everything in; an issue two projects' PRs link
    joins neither, and one another project has stays a suggestion.
  - **An update is owed only when the numbers can't vouch.** A plan under
    way whose PRs merged in the last 14 days, inside its issues' pace and
    any hard end, owes none, unless its lead's last update said at risk or
    off track, or its open PRs pile up: 3 or more that grew by 3 in 14 days,
    or whose median age passed 30 days (Jarred, Oct 5: a merge says less than
    a pile growing behind it). A row says "no update needed", the page says
    the numbers. Days
    are the team's (`projects.timeZone`), so the board and /api/v1 agree on
    "past its end". The rest open on a drafted update with "Post as drafted". A
    Planned plan whose PRs moved since its start reads In progress; that's
    derived, never written.
  - **A new plan takes what its issue says**: its Start date, its Priority
    for its place, and a target still ahead as the outlined answer ("Through
    its target, Oct 21").
- **Every save can be taken back, and nothing asks twice.** A plan's Save,
  a Remove, a posted update and People's "Go back to config.js" each leave
  a receipt where the click was, with Undo; a removed plan is kept, so its
  Undo brings back its updates, place and waits. "/" finds within the
  Overview, Roadmap and People; on a project's page "a" adds an issue and
  "u" posts an update. A new plan opens with its name and end, the rest
  behind More.
- **A default is safe to take blind.** An outlined end never shortens a
  plan, and "New end?" offers only ends after its current one. Where
  nothing is asked (a page's Plan line, an Overview row) there's no strip at
  rest, only a quiet "Change" that opens one with nothing outlined.
- **Every guess can be checked in one place.** Decide ends with "Filled in
  on its own this week": issues that joined by a link (each with its
  Remove), PRs counted by a link, plans read In progress from their PRs, and
  updates skipped because the numbers vouched.
- **A project reads sensibly before anyone sets it up**, as prod will on day
  one (`?state=fresh` on the dummy board: labels on PRs, nothing else). Only
  an issue in the projects repo (`settings.repo`) names a project and sets
  its lead; a labeled issue anywhere else is work inside the project, since
  on real data people label task issues, and the first one labeled renamed
  the project. With no projects repo set, every name comes from its label.
  A project with no naming issue is named from its slug, with an acronym
  list so it reads as people write it ("GA4 events", "PLP server
  component", "npm token"), and its header says "No issue names it yet",
  whose door says to label one in the projects repo. With no projects repo
  set that fact is gone: it was true of every project and nothing could
  change it. It's led by its author with the most PRs, and when that author
  is its only one the header shows no face, since the lead fact already
  names them (once it was the face, the lead and "One author", in three
  lines).
  An unassigned issue has no lead, never "ghost". A guessed lead's login is
  its normal link, followed by the word "guessed" in ink-3,
  dotted-underlined, whose hover gives the reason; the same look on the
  Overview, Decide and the project page. The dots sit on the word, never
  the login, since the login opens People. When every lead in a table or
  section is guessed it's said once (the column head "Guessed lead", a
  phrase that reads in caps where "Lead, guessed" read as a CSV header;
  Decide's "Leads guessed" line per section) and rows show just the
  login. With no projects repo there's no issue to assign, so the hover
  says only "Give its plan a lead to name one". A project's start, while its work is open, is its oldest open PR,
  the same day on every view.
- **Yours first.** The Overview opens with your projects (you lead it, or
  you have a PR open or merged in the last 14 days), and My work carries a
  "Your projects" fold, amber only when the call is yours.
  The Yours table keeps the Time open and Last activity columns as blank
  slots (blank head and cell, same widths as All projects), so the Lead and
  the other columns line up between the two tables.
- **The review board knows projects**, by the tab's one rule: a parked
  project's PRs sink in every ranked lane (their why says so), the last two
  open PRs of a plan in progress win ties, and the PR popover names the
  project. Nothing leaves the board, and no lane changes.
- **A call is made where it's seen.** The call strip sits under a project
  page's Plan line for any project and in an Overview row's details,
  starting collapsed wherever a question is asked (the Roadmap's plan
  details show the full set from the start), and
  each Decide section answers every row at once, the wording naming the day
  its button does ("Promise all 7 by Oct 31"), each row keeping its
  receipt, with Undo all.
- **Open boards stay current.** The server sends `projectsChanged` after
  every Projects write and sync; the tab refetches once a burst settles,
  keeping the old numbers on screen meanwhile.

## Settings & configuration

- **A control lives where its effect is visible.** Notification prefs
  behind the bell, filter defaults inside their filters ("Make this my
  default" when the session differs), team and repos edited on the board
  surfaces that show them. The Settings panel is the home of last resort,
  not the junk drawer.
- **Identity data is not a setting.** Your team, repos, and regions are
  workspace data with their own editors; embedding full pickers in a
  preferences panel cost 31% of its scroll and made it a "large list"
  (owner's words, then measured: 2,846px, 20% visible at once).
- **The panel must be seeable whole.** The test for done: a first-time
  user can enumerate every setting without scrolling much; verbs (refresh,
  reset) and rarely-touched timers fold into one Advanced disclosure,
  destructive action last.
- **Two knobs on one concept is one too many.** Derived values (rot =
  2.5 × warn) beat sibling fields nobody tunes independently.
- **Sticky headers over scrolling interactive content need an explicit
  z-index and an opaque background** — every `.hit` control is positioned
  and will paint over an unranked sticky header in DOM order (this
  shipped as a real mobile bug).

## Feedback & celebrations

- **Only cheer what the user caused.** Board-relative facts improve
  passively (your rank climbs when someone else's reviewed PRs merge
  away); a celebration gated only on the fact's transition fires "at
  random" from the user's seat. Require the user's own action in the
  gate (climbing demands your own stamp count grew).
- **A deploy says so, calmly.** The server names its build in
  `initialize`; when a reconnect brings a different one, the board shows
  "Pulldasher was updated." with a Reload button, never an automatic reload,
  which would lose a half-typed plan.
- **Nags are once per subject** with an explicit refire rule (overtaken
  refires only after you reclaim and lose the spot again); dedupe keys
  name the subject, not the tick.

## Charts and dates

- **Charts are Recharts, drawn in SVG, and colored only with the tokens.**
  SVG takes `var(--ok)` in a fill, so dark mode costs no redraw, the same
  rule the hand-drawn Stats charts follow. Canvas libraries (uPlot, Chart.js,
  ECharts) were set aside for exactly that: every theme switch would need a
  redraw with colors read out of CSS. Recharts is the heaviest thing on the
  board, so it loads in its own chunk with the views that chart; the review
  board never downloads it. The roadmap's load chart is the one exception:
  plain positioned elements on the timeline's own axis, so each week's bar
  sits exactly above the same weeks of every row.
- **Charts don't animate.** Motion on this board means something changed,
  and a chart drawing itself in on load says nothing.
- **Every chart says what it counts.** The unit sits over the y-axis
  ("Open PRs", "Developer-days each week"), the x-axis names the days or
  weeks, and hovering a mark gives its exact numbers. The load chart is the
  exception, with no y-axis: its headline beside the bars names what they
  count, and its dashed developer line is the one ruler. Look back's
  weekly chart is the other: its heading says what the bars count, so it
  carries no unit label either. A list of small weekly
  bars gets column heads that date its first and last week. Each chart
  answers one question, said plainly in its title ("Is the backlog
  growing?"): a cumulative flow chart was replaced by the open PRs each
  day and the PRs opened and merged each week, because it needed a
  paragraph to read, and "where the merged work went" gave way to where
  the time went, since merged PRs count a one-line fix the same as a
  month of work.
- **One color vocabulary across Stats and Projects**: ink for opened, green
  for merged or finished, brand for what is still open, a paler ink for
  closed without merging.
- **A date outside this year says its year** ("Oct 17, 2025"), everywhere
  `dayWords` writes one; a year-old "since Oct 17" on a 2026 roadmap read as
  a future date.
- **One range per view, picked with one control**: the button that
  names the range, opening the presets an analytics tool offers beside a
  two-month calendar (react-day-picker, lazy with its stylesheet). A preset
  applies on click; a hand-picked range applies with Apply. Look back's
  range is the past days it measures (`range`, days after today blocked);
  the Roadmap's is the window it draws (`window`, a preset like `ytd` or
  whole months `2025-10..2026-09`, future days allowed, no 400-day cap).
  Neither view shows the other's, and no key in the URL means the default,
  so a link from before the picker opens as it did. Rejected: a row
  of segment buttons plus two date inputs (shaped for developers, not the
  product manager reading the numbers), and a second control for the
  chart's own window (two knobs on one concept). A chart instead shows at
  least 90 days ending on the range's last day and pales the days before the
  range, so a short range still shows its trend.
- **The roadmap moves by direct manipulation, in whole weeks.** Drag a
  row's grip (shown on the row's hover or focus, always on touch, since the
  rank beside it already says the rows are ordered) to change its priority (the order is the priority; there's no
  separate number to keep in sync), drag a bar to move the plan, and drag
  its right edge to change the length. Every drag has a keyboard twin:
  arrows on the grip reorder, arrows on a focused bar move it a week, and
  Shift with them changes the length. A plan's bar says its status by form
  (an outline while planned, a fill once under way, green when done, a gray
  outline when parked, faint when dropped), how firm its end is by its
  right end (crisp when hard, fading out when soft, running square to the
  edge of the weeks shown when ongoing), and its weeks by its length on the
  axis: inside it names only an end its form can't show ("Ongoing",
  "Promised" when it has room), and its hover and a drag say the dates. A click on a
  bar opens the plan under its row, read first, the way its project's page
  says a plan: the plan in a line with Decide's calls under it (the one
  asked outlined and focused), its latest update and Post an update, its
  team and lead, and only the facts it has. The fields wait behind Edit
  details, in one column, with the dates said as a sentence ("from the week
  of Aug 31 for 8 weeks, to Oct 25"). It all opens inline, never in a
  popover, a side sheet or a modal: those hide the timeline a plan is
  weighed against, and a half-typed plan shouldn't vanish on a stray click.
  A form holding changes keeps its place when another plan is opened. A
  plan with no project gets the same details, and its name opens them. Now,
  next and later is the same plan without
  week dates, for readers who want the order and not the weeks: a card in
  Next or Later says only the month its work starts. The columns are
  derived from the dates, never set by hand, so the two layouts can't
  disagree.
- **A plan's row at rest is one line: rank and name.** A second line only
  when Decide asks something, and then only its question, in amber with a
  dotted underline, its reason on hover; or, in ink, a clash with what it
  waits on, by name ("Starts before Shopify sync is done"): a row number
  reads differently in every grouping, so it would need a legend. So a row's height says it wants
  you, and amber on the Roadmap means Decide's questions only. An update
  owed ("Update due", "No update yet") is said where the lead looks, the
  Overview's Plan column and the opened plan, and a health word with
  nothing owed isn't said at all. The lead shows on the row's hover, in a
  slot it already takes, and "No lead yet" only in the opened plan. The
  bar's form says its status, and its hover and screen-reader label say it
  in words. A Now, next and later card says the same, with its lead.
- **A plan's end is hard, soft or ongoing.** Hard is a commitment that
  Decide asks about once it passes. Soft is an estimate: shown on the
  roadmap, never asked about, and passing it is drift said in ink. Ongoing
  is upkeep with no end. Every plan starts soft, so a date nobody chose
  never nags (Jarred, Oct 5: "we might want to be flexible if hard vs soft
  deadline"); "Commit through" is the commitment that makes an end hard,
  and Edit details has the choice. A plan with an end has a one-line "Done
  when", shown beside Decide's "Done?".
- **Every mark on the timeline says what it is, where it's drawn.** A
  mark that needs a legend gets rethought, not explained: an unlabeled gray
  line for a project's PR activity and an upright tick for its milestone
  were tried and cut because nobody could read them cold. Now a plan still
  in flight past its end grows a piece labeled "3 wk overdue" (amber only
  when it's the plan's worst call, always ink past a soft end, and faded
  past today), a
  milestone is a flag with its date while that's ahead ("Due Oct 29"), the
  flag alone once it passed (the overrun and Decide's question already say
  late), a project with no
  plan is a dashed bar that says "since Aug 17, no plan" (a short one says
  "since Sep 7" past its end), and the load chart labels its dashed line ("10 developers", always ink,
  the way to People; the wash above it was cut as a state wash) instead of
  carrying a legend. Its headline beside the bars is the answer and names
  what they count and over which span ("15 projects with PRs open this
  week", merged that week included). It doesn't say "being worked on":
  that's the lanes' 14 days, and one phrase over two windows put 39 over
  lanes that added to 43. In amber, "5 more than
  developers" when over), so the bars carry no label of their own; "from
  PRs" is in its hover. Today is brand words over its line, no filled tag. The chart draws only the weeks up to today: a forecast drawn from
  the plan list could only fall, since the list knows nothing that isn't
  decided yet, so its tail read as silly. Right of today it says the next
  four weeks in words the rows can check ("Next 4 weeks: 2 start, 3 should
  end", each count's hover naming the plans). With no plans yet the
  heading is "Nothing planned yet", the words right of today say where to
  start ("No plans yet. Start with the 7 that need one.") with a Plan the
  first one button that opens the first Needs a plan row's chooser, and the
  "have a plan · have none" line waits for a plan, since its first half is
  always 0. Stripes for projected
  weeks were cut the same way, and so were the count words' colored
  squares: each count word takes its bars' color instead. A soft end is a
  plain rounded end and a promised end has an ink cap ("Promised"
  when the bar has room), so a fade only ever means still going past
  today. A bar says it can be dragged with the
  grab cursor and a resize edge that shows on hover and focus. The line
  under the heading says only "Highest priority first", and its door
  says how to drag.
- **The timeline is built for a hundred projects in flight.** Every live
  project shows, planned or not, since the load is the point; lanes fold,
  and remember it like every fold. A project with no plan is one line (its
  name, lead and open PRs), and a find box narrows the rows by name, label,
  lead or team while the load chart keeps counting everything. Planning one
  takes one gesture: its plus (shown on row hover or focus, always on
  touch) opens a chooser under the row (from the week
  its PRs began, "Commit through" the end of a coming month or quarter, the
  nearest outlined, the same calls Decide offers), or drag across its weeks
  on the timeline. Projects with no plan sit in three folds by what Decide
  asks: "Needs a plan" (big enough to owe a plan, with a Plan it button),
  "Stalled" (Decide asks whether to park it, with a Park button), and "No
  plan needed", folded, which never holds work Decide asks about. A stalled
  project isn't also asked for a plan: its question is "park it?". The
  rows in these folds are as calm as plan rows, "lead · N open PRs": the
  question lives in the fold's title and the button, as on Decide. In team
  lanes, where no fold says it, the row says its call. A row planned or
  parked here keeps its fold while its receipt stands. Design it on the dummy board with
  `?projects=100`, not at a dozen rows. The header with the column names stays
  in place while the rows scroll, and month lines (quarter lines stronger)
  run through every row, so a span reads against the calendar anywhere on
  the page. The window is picked with the date range button (This quarter,
  Next 2 quarters, Next 6 months, Year to date, Last 12 months, This year,
  or any months on the calendar); with none picked it's last quarter and the
  next three (Quarters) or last month and the next six (Months). Each
  preset is drawn in the unit its name says, whatever the month (This
  quarter, Next 6 months, Year to date and Last 12 months in months; Next 2
  quarters and This year in quarters), so a bookmark keeps its layout. A
  span picked on the calendar follows its length: months up to four months,
  and up to a year that doesn't fall on whole quarters; whole quarters past
  that, rounded out. A window is at most five years; a longer link is cut
  to five and the URL says so. The Months and Quarters switch shows the
  unit drawn: with no window picked it picks that default, and with one it
  redraws the same window in that unit (out to whole quarters), so the lit
  option does nothing and Now, next, later keeps the window for coming
  back. Column names never collide and never drop a column's zoom button:
  full names while they fit, then short ones ("Nov", "Q4" with the year
  where it starts), then letters ("N"), then fewer names (a year in Q1's or
  January's place). Only a zoomed month's cut-off weeks lose their name
  under 8% of the width. Past seven month columns the Mondays' dates drop
  out of the header, and past eight quarters the month names do; the lines
  stay. ‹ and › step by the window's own length on every view; Today puts
  back the default, and shows whenever today is outside the window or a
  hand-picked span is on screen. A plan's edge chip moves the window to
  start at its plan. A window wholly ahead asks for no history. A column
  name zooms that quarter or month to the full width; the toolbar zooms
  back out one step to a window holding it (your place is kept) and pages
  to the period before or after, and the browser's Back does the same,
  since the window and zoom are in the URL. Done plans that ended before the window rest in one closed
  fold under the rows, "Done before Oct 2025 · 12", so a year of history
  never buries the plan; ‹ brings each back into the rows as its weeks come
  into view. The initiative lanes hold only work under way, so they have no
  such fold. A done or dropped plan's details offer no Decide calls unless
  Decide asks about it; a done plan Decide asks about is never folded, and a
  week picked on the load chart narrows the fold by the chart's own rule.
- **Everything on the roadmap does what it names when clicked.** Nothing
  a planner would reach for is inert:
  - a week's bar in the load chart picks that week (arrow keys move the pick,
    Escape clears it), and the rows narrow to what was in flight or planned
    then, with the week banded through every row
  - the chart's counts filter to what they count ("94 with no plan") and
    pick their week, so a count and its rows agree, and the developer
    line's label opens the teams
  - a column or month name zooms in; Today comes back to the default
    window, or while zoomed to this period
  - a plan's chip at the timeline's edge moves the window to it
  - a plain click on a bar opens its details, and only a drag moves it; on a
    project with no plan, a plain click opens the chooser, and only a drag
    plans it. Escape cancels a drag, a saved move offers Undo in place, and
    arrow keys reorder within the list on screen (lanes too), said aloud
  - a plan's name opens its project's page, a lead opens their row on
    People, a row's words open its details (on its updates, with focus in
    the box, when the words are about an update), what it waits on opens
    that plan from its details, the milestone flag opens the project, and
    the overrun opens the plan
  - a Now, next, later card, and the Plan cell in the project list, open
    the plan on the timeline
  The test for a new mark: what would someone expect clicking it to do?
  Build that.
- **The weeks ahead count what nobody decided.** A chart that counted only
  the plans after today would drop off a cliff at today and say the team
  frees up next week, when nothing says so. Instead every open project big
  enough to owe a decision (the rule Decide uses) keeps counting in the
  weeks ahead when it has none (a paler tint of the same colors), a plan
  still in flight past its end keeps counting, ongoing work counts every
  week from its start, and parked, finished and
  dropped work stops. A project counts once, however many of its plans
  run. The only way to bring the future down is a decision, which is the
  point. A picked week's rows come from the same rule as its bar, so the
  count and the rows always agree.
- **Look back's "projects" are labeled projects.** "Projects a week" and
  "Projects per person" count only work filed under a project; a PR with
  none doesn't count on its own (it made one person 53 "projects" a week on
  a 46-project board), and "Not in a project" says how much is outside
  them. When more than half the days are outside a project the Projects
  per person tile steps aside (on 88% unlabeled days it measured the
  labeling, "0.5, was 0"); the column stays. With no plan ever saved, the On the roadmap and Plans done tiles
  give way to one line: "No plans yet, so nothing here is judged against
  one."
- **Look back counts days, not PRs.** "Where did our time go" can't be
  read off merged PRs: a one-line fix and a month of work each count once.
  A developer-day is a day someone did something on a PR (opened, merged,
  commented, stamped, reviewed), split across the PRs they touched that
  day, so one person's week always adds up to the days they worked, and a
  project's share is the share of people's days it took. Writing and
  reviewing are split because review is where the time goes that nobody
  plans for, and "whose PR" says whose work it went to. Everyone's weeks
  are one chart of two named strips, writing over reviewing, each name over
  its own bars, so there's no legend to learn (three greys and two
  swatches couldn't be told apart). Each split is one list: every row draws
  its own weeks on the same scale in one color, and its name opens the row;
  anything that leaves the view (count only this team, show it on the
  roadmap) is inside the opened row. The table heads stick under the
  section title. People sit in
  their teams, sorted by name, so a retro opens on the shape of the work
  rather than a leaderboard; a column sorts within the teams. Every PR is a
  board row with its days as a footnote. The tiles open on what a retro
  asks first, each against the days before, and count every day; each one
  clicks through to the split that explains it, its rows banded under the
  tile's word ("Reviewing · 55%"). The Writing and Reviewing switch sits on
  the weekly chart it changes. The weekly charts plot every week of the
  chart's window, zero-filled, and a week the range cuts off says so ("4 of
  7 days") rather than reading as a slow week; the week the range starts in
  splits, its days in the range drawn full and its earlier days paler on
  top, so no bar counts days before the range. "Is the backlog growing?"
  is one `BacklogSection`, on Look back and on a project's page. Developer-days are ink:
  brand means "still open" on every chart.
- **A plan's dates go where people already look.** GitHub's issue fields
  show on a project's issue and on any board that lists it, so
  `bin/sync-issue-fields` copies each plan's dates and priority there,
  rather than asking a team to open another tool. A person's value always
  wins: it fills blank fields and updates its own, and reports the rest.
  Reading goes the other way on its own: a Target date set on the issue is
  the project's target wherever one shows.
- **Where the work came from is words, not a color.** A plan can say it
  was asked for from above, or found by the team, as a fire to put out or
  its own pick, so a planner can see how much of the load anyone chose.
  The load chart says it in words under its roadmap count ("1 fire, 4 not
  said") once the rows are narrowed to the plans, each a filter like the
  counts above it, and says nothing until some plan does. At rest the count
  is only its two halves ("11 on the roadmap · 4 with no plan"). The bars keep their two colors: a hue per origin would
  need a legend. On Decide it's asked in the receipt, after the call, so
  saying it alone never clears a row.
- **Decide is a list that empties, sized for a Monday.** With no product
  manager, the tool names the calls owed instead of waiting for someone to
  notice: new work with no decision, plans past a hard end or their target,
  stalls, updates saying at risk or off track, work marked done or dropped
  whose PRs are still open, and parked work that moved. Work with fewer
  than 3 PRs ships without a call unless it stalls, so the first visit
  isn't a hundred rows. Each row says why it's there in words, under its
  name and lead; the facts the call turns on (team, size, people, target)
  are on the reason's hover. Each call is
  one click that writes the roadmap: commit through the end of a coming
  month or quarter, park, mark done, or drop. Each row's reason asks one
  question ("Done?", "New end?", "Commit to it?"), in amber, the row's one
  amber mark. Its suggested answer comes first on every row, the one filled
  button, so it sits in the same place down the list, then a bordered
  "Other answers" that opens the "Promise to finish by" and "Or instead"
  rows in place. The collapsed button uses the project page's answer words
  ("Move the end date to the end of Oct", "Restart, finishing by the end of
  Oct", "Promise to finish by the end of Oct", "Mark done", "Park", "Drop",
  "Mark ongoing") so it answers the question alone; the expanded rows keep
  the short "End of Oct". A promise says its end one way everywhere: the
  buttons, the section's bulk button, the receipt and the accessible names
  all read "by the end of Oct" (or "by its target date, Nov 1"). A button's
  accessible name starts with the words it shows ("Mark done: Akeneo"), so
  a voice user can say what they see.
  The reason is one short sentence ("3 weeks overdue, 4 new PRs since.") on
  Decide, the project page and the Overview's hover. A section whose rows
  all share one question and one suggested answer asks it once in its
  header, plural ("Stalled · 13 · Park them for now?"), its bulk button
  the filled main action, and each row is one line ("Plp server component ·
  dhmacs · no PR activity for 268 days") with an outlined answer button and
  Other answers; rows whose answers differ keep the full card. On the project page the
  row listing a project's child projects is labeled "Projects in it", not
  "Parts", which at iFixit means repair parts; every card starts collapsed. After a call, focus lands on the receipt's
  words, with Undo the next Tab, so an extra Enter never undoes it. After
  Undo, "Put X back as it was." holds the receipt's place, with nothing to
  click in it, and the answers come back below, so a double-click on Undo
  never answers again; the Roadmap's receipts and a project page's filing
  do the same. The
  roadmap names the same call on the plan's row, the question in amber. Every receipt says what happens next and
  offers Undo, which puts the plan back with the times the call replaced,
  so the row is asked again after a reload too; a failed save says so in
  the row. j and k move between rows. The same strip runs on a project's
  page under its "Decide asks" line. A decided row
  stays where it was, every line in place, in quiet ink (not dimmed:
  opacity took its text under the contrast floor) and saying what was
  decided, from the click on rather than when the save returns, so the
  next row never slides under the pointer between two clicks; it stays
  after a trip to a project page and back. Every plan still under way is
  judged on its own, and closing a project's issue counts as a decision,
  so the two records can't quietly disagree. Activity means real work (a
  push, a person's comment, stamp or review, opening or merging), never
  GitHub's updated_at: a label edit moves that, and one labeling pass once
  made every project look worked on that morning and hid every stall. Every
  Projects view weighs every project, whatever the filter bar narrows (see
  "The Projects tab" below). A team switch
  gives each team's lead their own rows. The tab's label counts what's
  left, and `GET /api/v1/decide` lists the same rows for a script or a
  Claude session. A list nobody owns doesn't empty, so it names whose week
  it is: people take turns, a week each, and every reader counts the same
  weeks from the Monday the turns were set, so nothing assigns them.
- **What a plan waits on is words, not lines across the timeline**: in its
  details, "Search reindex, which ends Nov 8", and on its row only when
  it's the thing owed, in amber: "starts before Shopify sync ends". Linear
  draws dependency lines, but ours would cross team lanes and every row
  between the two ends, and the words already say the one thing the
  planner acts on. Edit details offers only choices that can be saved:
  never the item itself, dropped work, or a loop.
- **A team lane's load is one sentence in its header**: "5 being worked on
  this week, for 4 developers", amber in its last words ("more than it can
  staff") once that's as many as the team has developers, because then at
  least one piece has one developer or none. It counts what takes people
  this week: plans under way, projects with PRs open and no plan, and done
  or parked plans whose PRs still moved in the last week. Decide's team
  sentence uses the same count (`model/teamLoad.ts`), so the two can't
  disagree, and offers a Park beside each of the lowest in priority. With no effort
  estimates in this workflow, work in flight against people is the one
  honest measure; the planner judges the rest. The lane also draws the
  point where its people run out: a dashed amber line before the row in
  flight this week that's one more than the team has developers, counting
  plans in priority order and then its projects with no plan. It says so
  in words ("Below here: more being worked on this week than Store's 4
  developers can staff"), turns the priority order into what to park, and opens Decide
  on that team. It only shows with nothing narrowing the rows, since a
  cut through a filtered list would mean nothing.
- **Initiatives come first, on the Roadmap and the Overview.** Both open
  grouped by initiative (the one shared Group by), so the resting page is
  the short ranked list a manager compares, not every plan. An initiative is
  a name, a goal, one owner and its own rank; its dates are read off its
  projects' plans, never kept by hand. Every project has one home: an
  initiative, Keep the lights on, Not tracked, or none (Unsorted, shown only
  when it holds a project, and asked about on Decide until it's empty). Not
  tracked work is left out once, where the data comes in, so every count,
  load, capacity line and question is tracked unless it names the full set
  on purpose (a person's own list, one project, history); its rows close
  the Roadmap and the Overview in a ledger that rests closed, with no rank
  and nothing owed. Three amendments to the rules above, for initiative
  lanes only (2026-10):
  1. **A lane holds what's under way.** An initiative lane holds its plans
     planned or in progress, its live projects with no plan, and any plan
     Decide asks about, whatever its status; its finished, dropped and
     parked plans live on its page under "Done or dropped". Team lanes and
     Group by None still draw every plan: Keep the lights on would
     otherwise open to twice the rows.
  2. **Its grip sits in the gutter, left of the band.** The band keeps the
     Fold contract (a click anywhere on it folds; rank, name, the rows it
     holds, the chevron, and one ink phrase of dates and counts, "Jul 13 to
     Nov 1 · 1 plan with an end date · 3 ongoing"), so the grip that ranks it is its
     own control outside that target, with the arrow keys, the way a row's
     grip works. Dropping a plan on another initiative files its project
     there and leaves its priority alone; its keyboard twin is File
     elsewhere, in the plan's details and on the project's page. A closed
     initiative's lane takes no plan, as no chooser offers it.
  3. **Lanes rest closed unless they hold a Decide call.** Twenty closed
     bands read as the table of contents a manager ranks on; twenty open
     ones are the long page again. A link that opens a plan opens its lane
     first, as a click on the band would.

  Inside a lane its rows are numbered by their place there (1, 2, 3), under
  the band's own number; a row's priority on the whole roadmap is in its
  grip's label and the number's hover, never a second number beside it.
  "Priority" is the one word for order, for lanes and rows alike, on grips,
  hovers and receipts; a receipt names the number its row shows ("Moved
  Cache warmer to priority 1 in Site speed"). A band with no grip keeps
  the grip's column, so every label starts at one x, and a row with no
  number keeps the number's, so every name in a lane does too. An
  initiative's band, on the Roadmap and the Overview alike, ends a long
  name in an ellipsis, keeps its count, and on a phone puts its detail on
  its own line. A closed initiative
  says "Closed as done Sep 20" everywhere; an open one whose plans all
  stopped says "Nothing under way since Sep 20".
  "File" is the one word for putting a project in an initiative: the
  opener ("File elsewhere"), the chooser, the button, the receipt ("Filed
  in Release safety", "Filed Image CDN in FixBot chat") and its hover.
  Filing into Not tracked is the one exception, with one receipt on every
  view (Decide, a plan's details, a project's page): "Marked Not tracked,
  so it counts nowhere. Decide asks again if it grows." Not tracked is
  the home's name, capital N, in every answer and receipt ("Keep Not
  tracked", "Still Not tracked?"). Under an Unsorted band a row's Plan
  cell asks its question ("Which initiative is it in?"), not the band's
  name again.
  There is one chooser, one layout, on every view: "File in [select]
  File Cancel". An Unsorted row's File is its answer; Track it, File
  elsewhere, a plan's details and a project's page open it with Cancel;
  Needs a plan shows it alone, since its plan answer carries the pick.
  A plan with no project asks the same way: "Its project [select] Link".
  An opener (Track it, File elsewhere) stays where it is on every view,
  says it's open, and opens the chooser on the line below; a second click
  on it closes it. With nothing offered chosen (a home that closed since),
  the chooser says "Choose where it goes". Filing is offered once: while
  a plan's Plan line asks where its project goes, its Initiative line
  only says the home.
  The chooser shows only while the project is filed nowhere; a filed
  project's plan answer stays a plan answer. Filing from a plan's details
  is a drop's keyboard twin: its receipt and Undo sit under the row in
  its new lane, with the focus on the receipt's words. A question or a
  clash in a row's words does the natural thing on a click: the question
  opens the plan's details, the clash the plan it waits on, each with the
  focus on the details' Plan line, so a second Enter answers nothing; the
  answers are a Tab away. A question about a project with a plan under
  way (Still Not tracked?) is said on that plan's row, and its lane opens.
- **Escape closes the innermost thing and gives the focus back to what
  opened it**: a chooser (not the details around it), the answers Other
  answers opened, an edit form. An answer strip's one Tab stop is its
  first answer that can be pressed, so an answer waiting on an empty
  chooser never hides Other answers from the keyboard. Opened, Other
  answers puts the focus on its first row's label, not an answer, so a
  second Enter (the keyboard's double-click) answers nothing.
- **After a click, a still pointer can't press what came under it**
  (`components/settle.ts`). A click often changes what sits under the
  pointer: a receipt replaces the answers, a row joins a section above,
  Other answers opens its ends. In the parts of a view that move when the
  initiatives feature answers a click (Decide, the Roadmap's lanes and
  details, the project and initiative pages, the Overview; not the load
  chart), a pointer click or a drop notes what's within 24 px of its
  point and where it sits. For 1.6 s, until the pointer moves away or a
  person scrolls (a wheel, the scrollbar, a touch pan, any key but a
  modifier alone), a press there reaches nothing (and the control dims
  with a small nudge; under reduced motion it dims and takes a dashed
  outline in its own colour) only if it lands on a control that arrived
  or moved since, or on the control just pressed within a double-click or
  saying new words. Where a control sits is its centre and its size
  before transforms, so a press's own scale is no move. The control just
  pressed is judged first: a toggle or a grip takes every press, whatever
  its press or its new label did to its box. A control that stayed put
  takes every press: a toggle closes again, the next week, a neighbour, a
  grip's drag. A press the browser counts as a double or triple click on
  the control just pressed is one click, an opener's too (it stays open);
  so a double or triple click is one click, and a press "to be sure" a
  second later lands on nothing new. A pointer moved onto a control that
  arrived means it once it rests there or a double-click's span has
  passed, so a sloppy double-click's drift doesn't. A touch has no
  pointer move between taps, so a tap on what came under a still finger
  waits out the 1.6 s, by design: a finger can't wobble off and back. What the click
  left (a receipt, Undo's words) gets the focus and is shown whole below
  the sticky headers, wherever it went. Undo's held words ("Put X back as
  it was.") stand where the receipt was until the pointer moves away, a
  Tab, or the next action. A failed Undo says the server's reason and
  keeps Try again. A run of lane moves, on one lane or several, keeps one
  receipt whose Undo puts the whole order back. Every Undo is named by
  what it takes back: "Undo: " and its receipt's words, without their
  full stop; a failed one is "Try the Undo again: " and the same words.
- **One drag, one change.** A bar moves a plan's dates; its grip moves it
  to another lane (files it, by initiative). A bar let go over another
  lane moves the dates its preview showed and stays in its own lane, and
  the receipt says the grip is what files it, since filing there too
  would change its dates and its project's home at once (a drag that
  drifts onto the next lane keeps its date change).
- **A question on the Roadmap is a row's amber words.** An initiative's
  own question (Did it reach its goal?) sits on a row like a plan's, its
  answers outlined at the row's end, not filled under a paragraph; the
  board's guess still says Suggested, as it does on Decide. On a
  phone a chooser's label goes above its select, as an answer row's does.
  "Unsorted" is the one word for a project filed nowhere, on every band,
  chooser, hover and split (the sentence form is "filed nowhere"). A plan
  with no project can't be filed, so it sits in its own "No project yet"
  lane, and Decide asks which project it is once it's active.
- **A plan's health is a word, amber only when someone owes something.**
  "On track" reads plain. "At risk", "Off track" and an overdue update are
  amber, because each asks someone to act: the planner to replan, the lead
  to post. Red stays CI's. An update keeps the plan as it stood, so the
  next one can say the end moved "2 weeks later" without anyone keeping a
  baseline by hand.
- **A comparison is words, not color.** Each count says how it compares with
  the same number of days just before, as a short mark ("+57", "was 6%")
  with the full sentence ("57 more than the 30 days before") in the tile's
  hover. A row of tiles uses one form: Look back's are all "was N" ("was
  335", "was 35%"), since a "-27" beside them read as a hyphen.
  More merged isn't always good news, so no green or red.

## Copy rules (static text is part of the visual system)

- **Say the thing, don't be clever.** Lane names state their contents
  plainly: "Waiting on you" / "Waiting on others", never a metaphor the
  reader has to decode ("Your move" tested badly — some developers didn't
  parse the chess reference, and clever-compressed titles read as
  AI-written).
- **One concept, one word, everywhere it appears.** The same underlying
  fact must use the same word in the lane title, the group eyebrow, the
  State filter, the notification title, and the settings toggle (an owed
  re-stamp is "Re-stamp" / "Re-stamp owed" on every surface; it was once
  also "Re-review owed"). Before adding copy, grep for the concept's
  existing word.
- **Team vocabulary is native, not jargon.** CR, QA, stamp, re-stamp,
  rebase come from this team's own workflow (v1 heritage, `cr_req` in the
  DB) and stay. What goes: internal engineering words the reader never
  chose — "scope" (say "filters"), "starved" (say how long it waited),
  "lens" (say "tab"), "wire" (say where the data comes from), codenames
  without their plain gloss ("cryo" → "parked").
- **No em dashes in rendered copy.** Comma, period, semicolon, colon, or
  the house "·" separator. (Comments may keep them; the reader never sees
  comments.)
- **Every curated lane's sub-line is a door** (`SubDoor` in Lane.tsx): the
  visible sentence states the ordering, hovering it opens what lands in
  the lane and how it's ranked. At most one shows per pane, where a
  threshold or an unclear inclusion changes what you see; never a date
  range a picker on screen already says. The rest carry their rule in
  the heading's hover. Every group eyebrow glosses itself the
  same way (WORD_GLOSS). The PR title is a door too: hovering the
  visible words previews the description, rendered and sanitized
  (markdown.ts, lazy chunk) — the "can I act on this?" read without
  leaving the board. Hover only, never click-pin: the title's click
  already means "open the PR". An empty description gets no door. A control that sits away from the thing it acts
  on names that thing in its own label, so the connection survives the
  distance. The test for any new mark, header, or lane: a
  developer who has never opened the legend can decode it from the screen
  alone. The legend documents; it never teaches.

## Verification discipline (how design changes get accepted here)

- Judge at **real render px** and zoomed, in-situ beside real neighbors, in
  **both themes** — on the dummy board (`npm run dev:dummy`).
- **The dummy board is the design bench: every mark's every standing must
  be permanently visible on it.** Viewer-relative lanes can structurally
  hide a state (a stack only nests when its members share one list, so no
  chain ever nested until the fixture was synthesized with uniform state).
  When a state can't occur naturally in the fixture, synthesize it
  deterministically and comment why.
- Prototype candidates with throwaway DOM/JS mutation in the live page;
  let the owner pick from *rendered* candidates, not descriptions.
- For any salience claim, do the arithmetic (area × contrast) — one
  "inverted salience" design shipped with the math actually backwards.
- The legend (`?` panel) is updated in the same change as any vocabulary
  change, but if a mark only works with the legend open, keep iterating.
