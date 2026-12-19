# Changelog

Notable changes to `dsh-maestro`, following
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). `package.json`
carries the current version and the newest section below must match it; `npm test`
enforces that, and `AGENTS.md` states the policy.

## [0.16.0] - 2026-12-19

### Added

- **Hub consent gate.** Relays to the hub now require person-consent before delivery, enforced via a consent card in the sender's conversation.

## [0.15.2] - 2026-12-16

### Changed

- **Support for DeepSeek Harness 0.3.x.** The `engines.dsh` manifest requirement is widened
  to `>=0.2.2-rc.1 <0.4.0-0`, allowing the plugin to run on the DeepSeek Harness 0.3.x release
  series without compatibility warnings.

## [0.15.1] - 2026-12-15

### Changed

- **The hub is the row, not a line under it.** The *Sessions* tab lists each session on one
  line: the radio comes first, then the title, and the row that is the hub says `(Hub)`
  beside that title and carries a tint of its own. Before, every session repeated the word
  under a radio of its own, so the choice read as a second paragraph instead of as the
  property of a session.

## [0.15.0] - 2026-12-10

### Added

- **The preselection is the person's to switch off.** The plan card opened with *Approve*
  already chosen and there was nothing to turn that off: a convenient default, and a weaker
  gate than the deliberate click it replaced. *Settings* now carries the switch — *Start the
  plan card with Approve already chosen* — and `relayPlanPreselect` sets the deployment
  default. It stays on, which is what was asked for; off, the card arrives with nothing
  chosen and approving takes a selection again. The setting is per workspace, like the rest,
  and the panel route is the only writer.

## [0.14.1] - 2026-12-10

### Changed

- **The plan card arrives with *Approve* already chosen.** The platform preselects an option
  whose label carries its own recommended marker, and the plan's approve option now carries
  it: the card opens with *Approve* selected, so authorizing the work is one *Submit* instead
  of a click and a submit, and refusing it is a deliberate change of that choice. The marker
  is the platform's, so it never reaches the reader — the label reads *Approve* (*Approva* in
  Italian) with the platform's own little badge beside it — and the verdict is read through
  the marker either way, so an answer that carries it and one that does not both count.

## [0.14.0] - 2026-12-10

### Added

- **The plan is read where the person answers, by default.** Filing a plan asks the person
  through a card in the conversation, and until now that card carried only the two buttons
  while the plan itself opened in the side panel. The *Settings* section now chooses: *In the
  card, in the conversation* — the default — puts the request, the steps and the budget in the
  card beside *Approve* and *Refuse*, and *In the side panel* keeps the platform's plan-review
  presentation. `relayPlanCard` sets the deployment default and the panel overrides it for one
  workspace; the answer the plugin reads back is the same either way, because the intent behind
  that presentation is a display switch and never a protocol.

## [0.13.2] - 2026-12-05

### Changed

- **The descriptions say what the plugin does now.** The package description and the plugin's
  own detail page still described the relay of three releases ago — a hub and an answer, with
  the limits. They now say it in the same breath as the working directories: the person
  approves the plan the work runs on (on a card in the conversation, or from the panel), sees
  every decision the hub took alone and is asked the structural ones, chooses how much
  initiative a sibling may take, and reads cards written in their own language.

## [0.13.1] - 2026-12-04

### Changed

- **The sections are in the order the person asked for**: *Sessions*, *Settings*, *Plan*,
  *Relays*, and the window opens on the first one. A dot on *Plan* still carries the attention
  there when a plan waits for approval or decisions wait to be seen.
- **The context-menu entry is the plugin's name alone**: *Maestro*, not *Maestro: relay between
  sessions…*. The menu labels what it opens, and the window says what it is.

## [0.13.0] - 2026-12-04

### Added

- **A level that says how much a session may decide on its own.** The panel's *Settings*
  carries the choice, per workspace: *Only what the hub asks* — the default — *They ask the
  hub, and decide the small things*, *They decide for themselves*. At the first level a
  session that is not the hub cannot start a relay of its own (`obey-hub`), file a plan or
  record a decision (`obey-hub-plan`): it answers, and anything else travels back to the hub
  inside that reply, which the relay already delivers — so a doubt, a blocker or a choice
  still arrives, it just does not become work of the sibling's own. The level is also what
  the session's prompt says, which is where a model decides what to do before doing it; the
  two ends of it are enforced by the tools. `relayObedience` sets the deployment default, and
  the panel overrides it for one workspace.

## [0.12.0] - 2026-12-04

### Fixed

- **The cards the plugin puts in the conversation were written in English whatever the
  person spoke.** The heading of a decision review, the request label, the budget line and the
  two buttons are the plugin's own words — everything else on a card comes from the hub — and
  they ignored the language of the conversation: an Italian chat got *"The work needed 5 light
  decisions, taken without stopping you. Do they stand?"* above five Italian decisions. The
  frame now follows the language: the hub declares it with `language` on `relay_plan` or
  `relay_decision`, and when it declares nothing the plugin reads it from the request the plan
  quotes. Two languages are shipped, `en` and `it`; anything else falls back to English rather
  than guessing.

## [0.11.0] - 2026-12-04

### Changed

- **The relay window is four sections instead of one scroll.** The plan's own request used to
  arrive as one unbroken paragraph, and the switches, the plan, the decisions, the sessions and
  the ledger all shared the same column, so the window grew past the screen and the part that
  needed an answer was buried at the top of a wall of text. It now opens on *Plan*: the state
  and the budget, the request folded to three lines behind *Show all*, and one row per step
  that opens when you want to read what it asks — next to the decisions taken without asking,
  folded while there is nothing to review. *Sessions* holds the hub choice, *Relays* the ledger,
  *Settings* the two per-workspace switches, and a dot marks the section that wants you.

## [0.10.1] - 2026-12-04

### Fixed

- **A sibling whose title was read before it appeared stayed nameless.** The title cache
  remembered a missing title for its whole 30-second window and was invalidated only by a
  `session/title` event, so a session that became live afterwards — or one whose title came
  from storage — could not be addressed by the name the catalogue had just shown, and the
  relay answered `peer-unknown` with a list of ids instead. A missing title is now
  remembered for 3 seconds, and a session that appears invalidates its own entry. It was
  found by a check that failed once in this repository's own suite and passed on every
  re-run.

## [0.10.0] - 2026-12-04

### Added

- **Light decisions are the hub's to take, and the person sees them all at the end.**
  `relay_decision` records a decision the work needs. A light one — a switch, a default, a
  flag the person can flip later without changing the shape of the project — the hub takes
  itself with the recommended option and gets on with the work, interrupting nobody, and
  every one of them is listed in the relay panel and shown to the person when the plan is
  closed or on `relay_decision` action `review`, where they confirm them or say what to
  change. A structural one — which database, which protocol, a new dependency, a public
  interface, anything that changes the shape of the project — is asked of the person right
  away, with the recommendation and the alternatives, and what gets recorded is their
  answer. A decision the person answered themselves is already settled and is not shown
  back to them; one they have not seen is marked in the panel.

## [0.9.0] - 2026-12-04

### Added

- **The plan is reviewed with a card in the conversation.** Filing a plan with
  `relay_plan` now asks the person through DeepSeek Harness's own review surface — the card
  `ask_user_question` uses — with *Approve* and *Refuse*: the hub's turn waits on the
  click, and the tool result carries the decision back, so approving starts the work in
  the same turn. A reply in the person's own words is passed to the hub as their answer, a
  dismissed card is not an approval and leaves the plan filed, and the card is bound to the
  call's abort signal so cancelling the turn takes it back. A composition without the
  user-questions channel falls back to the conversation: the person authorizes in words
  and the hub records it.

### Removed

- The plan bar above the composer (0.8.0). It worked, and it was the wrong seat: the choice
  belongs where the model asks for choices, not in a strip the person never asked for.

## [0.8.0] - 2026-12-04

### Added

- **A pending plan announces itself in the conversation.** Above the composer there is now
  a bar — "Plan #3 is waiting for your approval" — with *Approve*, *Refuse* and *Details*,
  shown in the workspace whose plan is waiting and in no other. The relay panel never
  opens by itself, so a plan filed in it could sit unseen while its author was told "it is
  ready in the relay panel": this is the seat where the person is already looking, and
  *Details* opens the same panel. `GET /maestro/relay/plan` now names the workspace it
  resolved for a session-scoped read, which is what the bar decides by.

## [0.7.2] - 2026-12-04

### Fixed

- The relay panel never opens by itself, and nothing told the hub to say where it is: a
  person who had just been handed a plan was told "it is ready in the relay panel" with no
  way to find it, and authorized the work in chat instead. The tool's note, its refusal
  hint and the hub's own notice now name the path — the workspace row's context menu,
  "Maestro: relay between sessions…" — so the hub passes it on.

## [0.7.1] - 2026-12-04

### Fixed

- The `relay_plan` description still told the model that only the relay panel approves a
  plan, which is what made it answer "your approval has not reached the channel" to a
  person who had just authorized the work in the conversation. It now names all four
  actions and both ways the person authorizes.

## [0.7.0] - 2026-12-04

### Added

- **The person can authorize the plan by talking to the hub.** `relay_plan` gains the
  actions `approve` and `close`: the hub files the plan, asks the person in the
  conversation, and records their go-ahead. The plugin accepts that record only when a
  message from the person really arrived after the plan was filed — which a relay never
  can, since its source says an agent wrote it. The panel keeps its own three decisions,
  the card says when the authorization came from the conversation, and the tool still
  cannot refuse a plan on the person's behalf: only the panel does that.

### Changed

- **An approved plan is no longer revoked by the next thing the person says.** It is
  bounded by its own steps and budget, the person can close it, and a hub whose work has
  changed files a new plan, which needs a fresh authorization. Revoking it on any later
  message took back the approval the person had just given: a real workspace collected
  three plans — one of them re-filed to carry a note the person had added — and ran none
  of them, because every re-filing reset an approval that had to come from the panel
  while the person was authorizing it in chat.
- A refusal loses the `plan-stale` reason and gains `plan-no-answer` (there is nothing to
  record: the person has not spoken since the plan was filed) and `plan-missing`.

## [0.6.0] - 2026-12-04

### Added

- **A plan the person approves before any relay runs.** The hub files it with
  `relay_plan`: the person's request quoted as they wrote it, then one step per session
  it means to ask. The relay panel shows the plan with *Approve*, *Refuse* and *Close*,
  and until the person approves it every relay the hub sends is refused — recorded in the
  ledger, delivered to nobody. Once approved, each relay names the step it serves
  (`step: <n>`), **a step is worth two relays** and the plan as many as its steps allow;
  a relay outside the plan, or one that overruns a step or the budget, is refused. The
  members' own relays spend the same budget, so a spent plan stops the whole workspace and
  the coordinator has to come back to the person instead of widening the work on its own.
  A new message from the person closes the plan in force, because it answered the previous
  request. `relayPlanGate` is the deployment default (on), the panel holds the
  per-workspace switch, and the tool the model holds can file and read a plan but never
  approve one: the panel route is the only writer, and the hub is told the outcome.
- `GET /maestro/relay/plan` reads the plan in force, its steps and the budget each step
  has spent; `POST /maestro/relay/plan` takes the person's decision, and refuses (`409`)
  a decision about a plan that is no longer the one in force.
- `tell_session`, `ask_session` and `ask_sessions` accept `step`, the plan step a relay
  serves.

## [0.5.1] - 2026-12-04

### Fixed

- **A relay's answer belongs to the turn that actually read the request.** The plugin
  anchored it on the first turn to open after the delivery, so three requests queued
  behind one running turn were all resolved by that one turn: three senders received the
  same text, and a STOP order was settled with the report of the turn before it — before
  the turn that answered it had even started. The request is now identified by the id of
  its own message, which the queue preserves, and the answer is the closing text of the
  turn that contains it. In a real workspace this made a queued order look ignored when
  the target had in fact carried it out.

## [0.5.0] - 2026-12-02

### Added

- The routing switch is **per workspace**, and the relay panel carries it as a checkbox
  ("Route every relay through the hub"): one workspace can keep its work going through
  the hub while another keeps the free mesh, and the row config's `relayHubOnly` is now
  only the deployment default. `PUT /maestro/relay/config` accepts `settings.hubOnly` as
  a boolean, and `null` clears the workspace's own value so the default applies again.

### Changed

- A `settings` patch touches only the keys it names. It used to replace the whole map, so
  the panel switching the routing would have dropped every other limit that workspace had
  set — and a `null` would have been stored as a value, which the effective settings read
  as "not closed", silently losing the safety default.

## [0.4.0] - 2026-12-02

### Added

- **`relayHubOnly`**, closed by default: the relay is routed through the
  workspace's hub. The hub addresses any session, a session addresses the hub, and a
  relay between two sessions that are neither is refused with a hint to ask the hub to
  pass the request on. `relayHubOnly: false` in the row config reopens the peer-to-peer
  mesh.
- A refused relay is recorded in the ledger with state `refused` and the reason
  `not-through-hub`, so a bypass attempt is visible in the panel. It delivers nothing
  and answers nothing, and no chat is interrupted by a message about itself.

### Changed

- The peer notice follows the rule instead of only advising it: a session that is not
  the hub is told that it may address only the hub, and the hub is told that the other
  sessions come through it. The old text told everyone to "ask one of them", which the
  delivery now refuses.
- The answer leg is untouched: a reply to the hub is not a delivery, so answers keep
  flowing in both directions with the routing closed.

## [0.3.2] - 2026-11-30

### Fixed

- A relay could be answered by the **first turn of the target session** instead of the
  turn that claimed the request. The pending relay is registered before its request is
  in the log — that registration is what takes the in-flight slot — and it carried
  position `0`, which the tracker read as "the whole log": any event of that session
  arriving in that window settled the relay with the text of its very first turn. On a
  session that is already working, every request came back with the same stale answer
  (`turn 1`), which is how a hub came to report `NESSUN MANDATO` ("no mandate") for
  sessions that had answered in full. A relay is now `arming` until its position is
  known, an unknown position no longer means the start of the log, and a waiting relay
  recovered from the ledger without a position is closed as `expired` instead of
  holding its slot.

## [0.3.1] - 2026-11-30

### Fixed

- The workspace relay window closes itself after **Save**. It used to stay open with a
  confirmation line, while the configuration had already been written: writing it is
  the window's only purpose, and reopening the window reads what was stored. A refused
  write still keeps it open with the error, and the confirmation string it can no
  longer show is gone from both locales.

## [0.3.0] - 2026-11-30

### Added

- `ask_sessions`: one call fans out to several siblings, each with its own task,
  delivers them in parallel and returns one entry per session — answered, pending or
  refused — so a single report can be written from the whole set. A name the caller
  got wrong is reported on its own entry and no longer costs the rest of the batch.

### Changed

- Every relay tool now declares itself safe to run beside a sibling call, which is
  what makes the Harness dispatch calls issued in the same step together. Until now
  the driver treated them as exclusive, so several siblings were asked one after
  another however the model sent them.
- The in-flight guard is taken when the relay is recorded, before the target is
  handed the message, instead of after it: two deliveries dispatched in the same step
  can no longer both take the last slot.
- The peer notice states the two shapes of a fan-out: `ask_sessions` to collect every
  answer before writing one report, `tell_session` once per sibling to report each
  answer as it arrives.

### Fixed

- The Plugin Manager description no longer claims a relay reaches only an open
  session, and it names the fan-out tool.

## [0.2.0] - 2026-11-27

First public version: renamed from the internal `@local/maestro` to
`dsh-maestro`, MIT licensed, published from
<https://github.com/Paroca72/dsh-maestro>. Nothing earlier was ever released.

### Added

- Cross-session relay inside one workspace: the tools `workspace_peers`,
  `tell_session`, `ask_session` and `peer_changes`, with per-workspace hop and
  in-flight limits.
- A workspace **hub**: the hub is told to coordinate its siblings, and every
  session is told the peer catalogue and to go through the hub.
- The relay panel — siblings, hub choice, limits, ledger — and the relay entry in
  the workspace context menu, with its own icon.
- The return leg: the recipient's closing text of the turn that claimed a request
  comes back as another relay, so the recipient needs no extra tool to answer.
- The durable ledger `$DSH_HOME/maestro/workspace-relay.json`, retained per
  workspace and capped at 200 relays.
- Row config `relayMaxHops`, `relayMaxInFlight`, `relayAskTimeoutMs`,
  `announcePeersToModel`, `relayStorePath`.
- The Host half split into `lib/` modules, shipped with the bundle.

### Changed

- A relay addressed to a session that is not open now **starts** it — the Harness
  session controller resolves or resumes the target, reported as `woken: true` —
  instead of being refused. The read-only tools never start anything.
- With no hub pinned, the hub is the workspace's **first session created**, so a
  workspace coordinates itself without anyone opening the panel.
- The session **title** is the session's name: the short-lived label and role
  layer is retired, and a stored `labels` map is ignored on read and dropped on
  the next write (the `PUT` route refuses the retired key with `400`).
- **Add directory** hands the choice to the host's system chooser. The in-panel
  directory lister is no longer used by the panel; its route stays as a
  documented listing primitive, because a native chooser takes no start
  directory.
- The panel is a centred dialog over a scrim with its own background, rather than
  an overlay that clips against the page.

### Fixed

- The relay menu entry and the panel survive a **cold start**: the Client half now
  waits for the context-menu service instead of reading it once, which dropped
  the entry whenever the Client half applied before the service was published.
- The context-menu icon renders: the contribution passes `{ key }` rather than a
  bare string, which the menu ignores.
- Ledger assertions wait for the write to settle, since the append is
  fire-and-forget.

## [0.1.0] - 2026-11-27

Internal development version, never published; the first release is 0.2.0.

### Added

- Extra **working directories** for one session: the Host half registers each
  one with `ctx.sandboxPolicy.registerWritableRoot`, a dynamic prompt context
  tells the model where it may write, and the Client half renders the composer
  control and the panel.
- **Work here** through `ctx.workingDirectory.set`, which changes the working
  directory and no permission.
- The durable list `$DSH_HOME/maestro/session-directories.json`, with the routes
  to read it, list a directory level, replace it, and set the working directory.
- Row config `maxDirectories`, `announceToModel`, `storePath`.
