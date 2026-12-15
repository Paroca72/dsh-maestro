# Maestro — relay between sibling sessions of a workspace

Date: 2026-11-27 · Status: approved in design, ready for execution
Bundle: `@local/maestro` 0.1.0 → 0.2.0 (in-place extension, host half split into modules)

## Goal

A session of a workspace must be able to ask a sibling session of the
same workspace to do something, and receive the answer, without the user
doing anything in the destination window.

Outcome requested by the user (two real scenarios on the workspace *SC AI AutoTrader*,
which contains the sessions **MT5**, **cTrader**, **Web server**):

1. From cTrader: *"align the MT5 BOT with the latest changes"* — cTrader delivers to
   MT5 a task with the evidence of its own last turn; MT5 wakes up, applies,
   and its outcome returns to cTrader.
2. From cTrader: a new API is needed — cTrader asks the Web server to
   implement it and receives back the payload to call.

### Acceptance criteria (observable)

1. With A and B alive in the same workspace: a request from A produces in B's
   chat a message attributed to A; B runs a turn; A receives B's final text
   as a message that wakes it **without any action by the user in B**.
2. With B closed, A receives an actionable error that names B and **no token is
   spent**.
3. A chain beyond the hop ceiling is refused with a visible reason
   (no silent block).
4. Both messages are durable in the two logs with
   `source.kind === 'agent-message'` and the correct `senderSessionId`, and they appear
   in the panel ledger.
5. The panel lists the sessions of the workspace with name, role, state and
   the maestro marker; labels, hub and parameters are changed **only from the UI**.
6. A subagent session is never addressable: the controller's error
   is seen.

## Aegis Visibility

The relay touches four durable surfaces at once — a tool contract
for the model, a new persistence schema, per-agent prompt context and
an authority boundary between sessions — so the plan fixes owner, compatibility,
file boundary and verification before touching the already-tested files.

## Architecture

Single owner: the `@local/maestro` bundle. No change to the DSH core.

The mechanism already exists in DSH, in pieces verified on the installed sources
(0.2.2-rc.5):

| Need | Seam | Verified file |
|---|---|---|
| Who the sessions of the workspace are | `ctx.workspaceRegistry.list()` → `Workspace.sessionIds`, `path`, `title` | `dsh-workspace/src/types.ts:69-100` |
| Bringing a closed session to life | `ctx.sessionController.resolveAgent(sessionId)` → `{agent}` \| `{error}` (deduplicates the resumes, refuses subagent sessions) | `dsh-api-session-controller/src/index.ts:266-273`, `src/agent.ts:146-199` |
| Delivering and waking | `agent.followup(msg)` (new turn) / `agent.steer(msg)` / `agent.inject(msg)`, `agent.whenIdle()` | `dsh-agent/src/runtime-types.ts:234-272` |
| Building the message | `createUserMessage({content, source})` from `@deepseek-ai/dsh-llm` | `dsh-llm/src/message.ts:246-253` |
| Durable attribution | `{ kind: 'agent-message', form: 'relay', senderSessionId }` | `dsh-subagent/src/continuation-messages.ts:13-55` |
| Presentation already ready | the turn opened by an `agent-message` is rendered as an agent message | `dsh-client-ui-chat/src/client/chat/turn-trigger.ts:53-56` |
| Evidence of the change | `ctx.workspaceChanges.summary/diff` | service `workspaceChanges` |

Flow: name resolution → liveness check → `createUserMessage` with
relay source → `followup` (or `steer` if requested) → turn boundary
watcher → answer = last `assistant/message` of the turn that consumed
our message → delivery to the requester as a new relay.

Only **routing between siblings** is missing: `ctx.subagents.sendMessage` is limited
to the tree (a root and its subagents) and must be refused for our sessions.
The plugin replicates the scheme of `deliverToMember`
(`dsh-subagent/src/manager.ts:1165-1200`): lock per recipient, resolve,
message with attribution source, queue/steer delivery.

### File boundary (host half)

`index.js` today has 836 lines and owns a single function (the working
directories). Adding the relay to it means putting two independent responsibilities
in the same file, with shared helpers in between. The boundary changes:

| File | Responsibility |
|---|---|
| `index.js` | Bundle export (`name`, `inject`, `Config`) and composition: `apply()` loads the two stores and installs the two features |
| `lib/shared.js` | `RequestError`, `message`, `warn`, `send`, `readJsonBody`, `sessionIdOf`, atomic read/write of a store file and the "broken file" state |
| `lib/directories.js` | The existing feature: directory store, the three routes, the sandbox grants, the notice to the model (moved without behaviour changes) |
| `lib/peers.js` | Membership of the workspace, peer catalogue, labels, name resolution |
| `lib/relay.js` | Ledger store, guards, delivery, turn watcher, the four tools, prompt context, panel routes |

The client half stays **a single file** (`client.js`): the client bundle has no
verified local build step, so the split into modules there is a
probe (T9.0) with a declared fallback, not an assumption.

## Tech stack

Node ≥20 ESM with no additional runtime dependencies; Host half with `apply(ctx, config)`
and local ESM modules; Client half loaded by `window.__ModuleLoader__` (React
from the module table, no JSX, no local imports); JSON stores with atomic
tmp+rename writes.

## Baseline / authority refs

- Installed sources: `…\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\*`
  (lines cited above; read in this session).
- Existing plugin: `index.js` (836 lines; `apply` at 601, `install` at 465,
  `createStore` at 175, `describeWorkingDirectories` at 551, routes at 680/778/803),
  `client.js` (slots at 819 and 826, `Panel` at 397, `Control` at 358, dictionaries at ~329).
- Existing test harness: `%TEMP%\maestro-check\{check-bundle.mjs,host-test.mjs}`
  (63 green host tests) — enters the repo in T1.
- Design approved in this session (three user decisions): mail between peers with
  maestro as a role; open in the workspace with a ledger and hop ceiling; delivery
  only to live sessions. Entry from the context menu of the workspace.

## Compatibility boundary

- The bundle is **extended**, not rewritten: behaviour, routes and format of the
  directory store stay identical. The split into modules of T1 is a
  pure extraction, verified by the 63 existing tests before adding new code.
- **New separate store file** `$DSH_HOME/maestro/workspace-relay.json`:
  independent blast radius (a broken ledger must not make the
  directory list unreadable, which today goes read-only noisily).
- No service added to `inject`: `sessionController`, `workspaceRegistry`,
  `sessionTitle` are read with optional `ctx.get(...)`, so the plugin keeps
  loading even in a composition that does not mount them.
- `package.json`: `files` must include `lib` (without it, a published package would
  break) and exclude `docs/aegis` and `test`.
- The names of the four tools become a contract towards the model: documented
  in the README and `docs/DETAIL.md`.
- Limits not to promise: subagent sessions not addressable; no relay
  between different workspaces; no delegation of permissions; in relays only text.

## Requirement Ready Check

Satisfied: approved source = the design of this session; scope and non-goals
explicit; scenarios = the user's two examples; acceptance evidence = the 6
criteria above. No open blocking question.

## Change Necessity

`no-change`/`docs-only` are not enough: no DSH owner offers delivery between
sibling sessions (`subagents.sendMessage` is tree-scoped, `sessionController.prompt` is
Remote for the UI), and no existing tool lets an agent
address another one outside the tree. Minimum boundary: `index.js` +
`lib/*.js`, `client.js`, a new store file, `test/`, docs and manifest.
No change to the core.

## Existence Check

```text
Existence Check:
- Proposed new surface: 4 tools for the model, a store file, 3 routes, a panel
- Existing owner / reuse candidate: the bundle @local/maestro (owner) + the existing
  DSH vocabulary: source 'agent-message'/'relay' and the delivery scheme of dsh-subagent
- Why existing surface is insufficient: delivery between siblings does not exist in the
  core; the vocabulary and the delivery pattern instead exist and are reused
  instead of reinventing format and semantics
- Creation proof: T2 proves end-to-end delivery between two live sessions; if
  it fails the plan stops
- Entropy / retirement impact: no duplicated owner; the optional fallbacks on
  absent services retire when a composition always mounts them
- Decision: add-with-proof
```

## Complexity Budget

```text
Complexity Budget:
- Artifact class: plugin bundle with host half + client half
- Target files / artifacts: index.js (836 lines / 30.9 KB), client.js (38.2 KB), test/, docs/
- Current pressure: index.js already mixes store, routes and per-agent install of ONE feature
- Projected post-change pressure: +~700 lines in index.js ⇒ two unrelated features
  in the same file, ~60 KB, shared helpers in between
- Budget result: over-budget (add-in-place) | within-budget (after the split into modules)
- Planned governance: T1 extracts the modules without changing behaviour and verifies
  with the 63 existing tests before any new code; each module has a single
  reason to change; the client half stays one file with explicit sections until
  the T9.0 probe proves that local modules are supported
```

Plan-Time Complexity Check: owner fit = the bundle is the right owner, the *file* is not;
add-in-place risk = a relay bug can break the directory feature;
better file boundary = the five files of the table; recommendation = extract
helpers + add owner files.

## Ripple Signal Triage

Signals that fire: public contract towards the model (names and schemas of the
tools), persistence (new schema + recovery at boot), prompt context
per agent, authority boundary between sessions (one agent wakes another agent).
Canonical owner: the plugin. Consumers: the model in every session of the
workspace, the panel, the ledger. No external consumer, no
duplication of owner, no permanent fallback. Extended verification: regression
on the recovery of the log after a delivery (the source `agent-message` must
re-read) and on the guards of hop, cycle and liveness.

## Plan Pressure Test

Owner fit: a single bundle, no second owner. Top-level path: the
protocol lives in the message, not in the caller, so any future
orchestration (maestro-agent included) reuses it. Verification: T2 proves the
backbone end-to-end before UI and persistence. Executability: small tasks, each
with one command. Outcome: it proceeds.

## TDD Route

- Mode: `off` (session bootstrap).
- Decision: `skipped`.
- Authority: no explicit request for TDD; off mode does not route.
- Test posture: diagnostic reproduction + post-change regression in the harness
  brought into the repo (T1); the guards of hop, cycle and liveness are pure logic and
  have deterministic tests.
- Verification: the commands of each task + the 6 acceptance criteria.

## Tasks

### T1 — Pure extraction, behaviour unchanged
File: `index.js`, `lib/shared.js`, `lib/directories.js`, `test/check-bundle.mjs`,
`test/host-test.mjs`.
Purpose: bring the harness into the repo and move the existing code into the modules
of the table, without changing a line of behaviour.
Minimum change: `index.js` keeps `name`, `inject`, `Config` and `apply()` which
calls `applyDirectories(ctx, config, deps)`; `applyDirectories` is the current
code moved; the shared helpers go into `lib/shared.js`.
Compatibility: routes, store format, sandbox grants and notice text
identical.
Verification: (a) `node test/check-bundle.mjs` green; (b) `node test/host-test.mjs`
green with **all** the 63 pre-existing tests, unmodified; (c) live probe: the
three routes answer as before (`GET …/session-directories` 200,
`GET …/working-directory` 405).

### T2 — Proven backbone (derisk, stops the plan if it fails)
File: `lib/relay.js`, `index.js`.
Purpose: prove **a real delivery between two live sessions** with the minimum code.
Minimum change: `ctx.get('sessionController')` to resolve the recipient;
first import of the plugin, `createUserMessage` from `@deepseek-ai/dsh-llm`; a
temporary tool `maestro_relay_probe` registered on the agent context in
`install()`; delivery with `agent.followup(...)`.
Verification: (a) green harness with the new case that asserts content and `source` of the
delivered message; (b) real live proof with two live sessions of the same
workspace: the destination runs a turn and the message appears attributed.
Probes to close here: the bare import resolves under the loader; a tool
registered on `agent.ctx.tools` is visible to the model of *that* agent (fallback:
global registration with `ctx.agents.requireInitiator()` that filters the
definitions); the log of the recipient re-read after a reload accepts the source.
**If the live proof does not succeed, we go back to the design.**

### T3 — Identity and catalogue of the peers
File: `lib/peers.js`, `lib/relay.js`.
Purpose: workspace of belonging, list of the siblings, labels, state.
Minimum change: `workspaceOf(ctx, sessionId)` via `ctx.get('workspaceRegistry')`
(fallback: grouping by identical `session.header.cwd`, declared weaker);
`peerCatalogue(ctx, sessionId)` → `{sessionId, name, role, live, hub}`;
name = user label, otherwise title (`ctx.get('sessionTitle')`, then the last
event `session/title`, then the short id).
Resolution by name: exact match on label, then title; **more than one match ⇒
refusal with the list of the candidates**.
Verification: host test with a fake registry (two namesake siblings ⇒ refusal; label
beats title; no workspace ⇒ empty catalogue and no error).

### T4 — The four tools
File: `lib/relay.js`.
Purpose: `workspace_peers`, `tell_session`, `ask_session`, `peer_changes`
(the probe of T2 disappears).
Minimum change: definitions with narrow schemas and descriptions that say when
to use them; `relayMessage(sender, target, task)` →
`createUserMessage({ content: [header, task, answer rule], source: {kind:'agent-message', form:'relay', senderSessionId: sender.id} })`,
header `[<A> → <B> · relay #<n>]`, closing *"your final message is
delivered automatically to <A>: put the result in it"*; `attach_changes` attaches
the diff of the last turn of the requester via `ctx.workspaceChanges` (if the
semantics of `seq` are not clear, the summary of the most recent turn is attached
and it stays documented as best-effort).
Typed errors: `peer-unknown`, `peer-ambiguous`, `peer-not-live`,
`peer-subagent`, `relay-cycle`, `relay-limit`.
Verification: one test for each error; test that the message contains header,
task and answer rule; `peer_changes` never calls `followup`.

### T5 — Turn watcher and answer
File: `lib/relay.js`.
Purpose: close exactly on the turn that consumed our message and
deliver the answer.
Minimum change: from the log of the recipient (`session.snapshotEvents(seq)`) the
seq of our `user/message` is located, then the first subsequent `turn/end`;
answer = last `assistant/message` of that turn with text blocks;
delivery to the requester with a second `createUserMessage` (identical source) and
`followup`; `session/event` for the live case, `snapshotEvents` for the recovery.
`ask_session` waits with a timeout and on expiry **degrades to `tell`**, saying so
in the result.
Verification: host test on a synthetic log (closed turn ⇒ correct answer; turn never
closed ⇒ timeout and degradation; recipient disposed midway through the wait ⇒ outcome `failed`
and warning to the requester).

### T6 — Ledger, guards, recovery
File: `lib/relay.js` (+ `docs/DETAIL.md` for the schema).
Purpose: persistence per workspace, ceilings, recovery at boot.
Minimum change: store `{version:1, workspaces:{…}}` (key = workspace id, fallback
canonical path; atomic write; broken file ⇒ read-only and noisy refusal with
503 on the ledger routes); `relays` limited to the last 200; `maxHops` 3 and
`maxInFlight` 4 per workspace with a chain counter in the text of the relay; at boot
the pending ones are reloaded and, if the turn had closed while DSH was off, the
answer is recovered from the log.
Verification: host test (chain A→B→A refused beyond the ceiling; fourth relay in flight
refused; broken store ⇒ 503 and no overwrite; pending with an already
closed turn ⇒ answer delivered at boot).

### T7 — Routes for the panel
File: `lib/relay.js`.
Purpose: the UI reads and writes the ledger.
Minimum change: `GET /maestro/relay/peers?sessionId=`,
`GET|PUT /maestro/relay/config`, `GET /maestro/relay/ledger?sessionId=`, with the
same response shape and the same error handling as the existing routes; mutations
**refuse** invalid values instead of correcting them.
Verification: host test on the routes (405 wrong method, 400 invalid body, 409
session not live, 200 on the full round trip).

### T8 — Prompt context
File: `lib/relay.js`, `lib/directories.js` (registration next to the
existing one, same `promptHost`).
Purpose: every session of the workspace knows who the siblings are and how to talk to them.
Minimum change: `promptHost.context({name:'maestro-workspace-peers', order:121, text})`
only if the workspace has ≥2 members; text = catalogue (name — role — state), the
four tools on one line, the rule *"an ambiguous name is asked about, not
guessed"*; the designated maestro additionally receives the coordination mandate.
Verification: host test on the text (no sibling ⇒ empty string; maestro ⇒ mandate
present; closed session listed as not live).

### T9 — Client: entry and panel
File: `client.js`, `locale/en.json`.
T9.0 (probes): (a) find via `cordis_inspect` (client `Service`) the key of the
context-menu registry and the shape of the `workspace` target, then register
`{id:'maestro.relay.open', target:'workspace', order:120, resolve}`; (b) establish
whether the client bundle supports local modules before splitting it.
Fallback: (a) the panel opens from the control already existing in the composer,
labelled as workspace; (b) we stay at one file with explicit sections.
Purpose: a "Maestro…" item in the menu of the workspace and a governance panel.
Minimum change: panel in `shell.overlay` with the same discipline as the
current one (`aria-modal`, focus trap, focus restore, reset on close, only
theme tokens, no import of Harness packages), sections *Sessions*
(name/role/state/hub), *Ledger*, *Settings*; EN+IT dictionaries; new keys
in `locale/en.json` for the page of the Plugin Manager.
Verification: structure probe with `cordis_inspect` (slot occupied by the right id);
at the first real opening, visual check of contrast, focus and clean console;
every write action tried once.

### T10 — Docs, manifest, version
File: `package.json`, `README.md`, `docs/DETAIL.md`.
Minimum change: version 0.2.0; `files` with `lib` included and `!docs/aegis`, `!test`
excluded; description that names both capabilities; README with the four
tools, the error codes, the limits (subagents excluded, no relay between
workspaces, no delegation of permissions) and the local trust boundary of the
routes; `DETAIL.md` updated.
Verification: `node test/check-bundle.mjs` green (manifest, exports, locale, patch,
assets) and reading of the file list of the package to prove that `lib` is included.

### T11 — Final verification and delivery
Purpose: close the 6 criteria with evidence, not with claims.
Verification: (a) full harness green; (b) live route probe on 200/400/405/409;
(c) real end-to-end in the workspace *SC AI AutoTrader* — request from one session
to the other, answer that wakes the requester, both messages in the log with
`senderSessionId`, entries in the ledger; (d) reload of one of the two sessions to
prove that the source `agent-message` re-reads; (e) visual round of the panel;
(f) `plugin_manager` shows the updated bundle and the correct detail page;
(g) explicit regression: the working directories keep working
(addition, removal, "Work here").
Delivery: files presented to the user + report with what remains unverified.

## Verification (commands)

```powershell
node test/check-bundle.mjs          # syntax, manifest, exports, locale, patch, assets
node test/host-test.mjs             # functional host tests with stubs
# live route probe on the running host (port of the current GUI)
Invoke-WebRequest "http://127.0.0.1:<port>/maestro/relay/peers?sessionId=<id>" -Method GET
```

The end-to-end (c) requires two live sessions of the same workspace: it runs
in the GUI of the user, not in isolated tests.

## Risks and unknowns (each with a fallback)

| Unknown | Fallback |
|---|---|
| Visibility of the tool registered on `agent.ctx.tools` | **Resolved in T2**: scoped registration works (`toolMode: "scoped"`) and the tool appears among those callable by the agent. The global fallback stays in the code only for a composition without scoped `tools` |
| Bare import of `@deepseek-ai/dsh-llm` under the loader | **Resolved in T2, in the negative sense**: the bare specifier does not resolve for a bundle linked outside the profile, so the literal constructor **is the production path**, not a safety net. The real delivery validated it (durable splice + attribution). The import is still attempted first because a bundle installed *inside* the profile can resolve it |
| `workspace` family of the context menu not extensible | Panel opened from the control in the composer, labelled as workspace |
| Local modules not supported in the client bundle | A single `client.js` with explicit sections |
| `sessionController` absent in a composition | Explicit `peer-not-live` error: without a resume owner nobody is woken and we do not pretend to succeed |
| Semantics of `workspaceChanges.summary(seq)` | `attach_changes` attaches the summary of the last turn, documented as best-effort |
| `sessionTitle` absent | Title from the last event `session/title`, otherwise the short id |
| Breakage of the extraction of T1 | The 63 pre-existing tests, unmodified, are the proof; the host half is reloaded by HMR and the change is reversible with a revert of the files |

## Non-goals

Automatic reopening of closed sessions (explicit choice of the user); relay between
different workspaces; subagent sessions; attachments and images in relays; any
form of delegation or change of permissions; a maestro-agent with its own LLM engine
(the maestro stays a role held by a session).

## Retirement

No removal of a feature: the working directories stay intact and
verified in T11 (g). The probe of T2 is deleted in T4. The optional fallbacks
on absent services have a declared retirement condition: when a
composition always mounts them, the optional read can be tightened into `inject`.
The split into modules of T1 leaves no residue: no duplicated file, no
convenience re-export.

## Execution route

`inline`. Reason: a single owner, tightly coupled files and a sequence with
real dependencies (T4 depends on T2, T5 on T4, T9 on T7); delegation would not pay
the coordination cost. Fallback: none needed. Evidence: map of the files
and existing harness read in this session.
`User confirmation required: no` for the execution; only the go-ahead of the user is needed
before writing code, as agreed.

## Execution checkpoint

Updated at the end of T2. The findings below hold for all the remaining tasks and
must be read before starting again.

### Done and verified

- **T1 — pure extraction.** Done. `index.js` (entry + `Config`),
  `lib/shared.js` (errors/log/body/id/home), `lib/directories.js` (the existing
  feature, moved without behaviour changes), `lib/relay.js` (new).
  Harness brought into the repo: `test/check-bundle.mjs`, `test/host-test.mjs`.
  Evidence: check bundle 8/8; host tests **58/58**, identical to the baseline measured
  by running the same test on the pre-extraction `index.js`; live routes 200/405/200/400.
  Refinement with respect to the file table: the store stays in `lib/directories.js`
  and the mechanics of the atomic write are extracted into `lib/shared.js` only in **T6**,
  when the second consumer exists — extracting earlier would be speculative
  abstraction.
- **T2 — backbone.** Done and proven live on 7 real live sessions.
  Delivery from `session-fc431156…` to `session-4801599a…` (workspace *SC AI
  AutoTrader*): `resolved: true`, `delivered: true`, `wasLive: true`,
  `spliceFound: true`, `attributionFound: true`, and the trace in the log of the
  recipient `agent/inbox/spliced → turn/start → agent/inbox/spliced` with
  `seq` advancing (100 → 105). Tool visible to the agent (`Tool/listTools`).
  Host tests: **71/71** (58 pre-existing + 13 new).
  Infrastructure note: the stub of the harness kept **a single** listener per
  event and overwrote the one of the directories when the relay added
  its own; now it keeps a list and the tests fire all the listeners (`host.emit`).

### Operational recipe: reloading the Host half

**A real write** to `C:\Users\ASUS\.dsh\profiles\desktop\cordis.patch.yml`
makes the profile reconcile and **re-imports the modules of the bundle**, so the new
code goes online (verified: 404 before, 200 after). A simple change of
`LastWriteTime` is **not** enough. HMR does not watch the bundle linked outside the
profile (`ignored: **/node_modules`, `root` resolved on the basis of the profile),
so without this trick the live verifications of the remaining tasks would fail.
Practice: add an empty line at the end of the file and then truncate it to the
original size (1263 bytes), which is exactly what was done here and
leaves the profile identical to how it was.

### Done and verified — T3, T4, T5

- **T3 — identity and catalogue.** `lib/peers.js`: membership of the workspace from the
  registry (fallback documented per directory, covered by the tests), title from the
  title service with a cache invalidated on `session/title`, name = user
  label → title → short id; exact resolution on name, then id, then unique
  substring, with refusal and candidates when it is ambiguous.
  **Live proof on real data**:
  `GET /maestro/relay/probe?peers=session-fc431156…` → workspace *SC AI
  AutoTrader* with `via=registry` and the peers named **MT5** and **cTrader** by
  their real titles.
- **T4 — the four tools.** `workspace_peers`, `tell_session`, `ask_session`,
  `peer_changes`, registered in the scope of the agent (`toolMode: scoped`,
  `tools: 4` on each of the three live sessions of the workspace). Typed errors:
  `relay-self`, `peer-unknown`, `peer-ambiguous`, `peer-subagent`,
  `peer-not-live`, `relay-cycle`, `relay-limit`; precedence: self → name →
  subagent → live → chain → in-flight ceiling → resume owner.
  `attach_changes` attaches the summary of the files changed in the last turn of the
  requester (`workspaceChanges.summary` on the event `workspace/changes`), and
  `peer_changes` reads the last closed turns without waking anyone.
- **T5 — return.** The watcher follows the **turn that claimed the request**
  by re-reading the log (`progressFrom` from `insertedSeq`), not the stream of events:
  a lost notification no longer leaves a relay hanging forever. The answer is
  the last assistant text of that turn, delivered to the requester as a
  second relay. `ask_session` waits with a timeout and degrades to `pending` instead
  of failing.
- **Live proof of the full cycle**: delivery from `session-67b8979b…` (a real session
  but **closed**, chosen on purpose) to `session-4801599a…` of the workspace →
  `delivered: true`, `spliceFound: true`, `attributionFound: true`,
  `targetStatus: running`; within 10 s turn 3 of the recipient closes and the
  probe reports `settlement: relay#1 turn=3 text=[OK] delivered=False
  reason=sender-not-live` — the answer was captured and the return was
  refused **only** because the sender was not live, so the proof did not wake
  anyone.
- **Host tests: 104/104** (58 pre-existing + 13 of the probe + 33 new), stable over
  three consecutive runs, including the races on the order of the settles; one test
  costs 5 s because it really proves the expiry of the timeout.

### Done and verified — T6, T7

- **T6 — durable ledger.** `lib/relay-store.js`:
  `$DSH_HOME/maestro/workspace-relay.json`, schema
  `{version:1, workspaces:{<key>:{hub, labels, settings, relays}}}` with the
  key of the workspace id (fallback canonical path, then session id). The mechanics
  of the file (memoized read, atomic write tmp+rename, "unreliable" state,
  serialized write) are now **a single one** in `lib/shared.js`
  (`createJsonFile`) and serve both features: the abstraction was made only
  when the second consumer existed. `relays` limited to the last 200.
  Labels and hub come from here; the effective ceilings are
  `{...default, ...settings}` with the deployment defaults in the `Config` of the line
  (`relayMaxHops`, `relayMaxInFlight`, `relayAskTimeoutMs`, `relayStorePath`).
  **Recovery at boot**: the relays left `waiting` are re-adopted and, if the turn had
  closed while the app was off, the answer is derived from the log; if the session
  is not live, the entry closes as `expired` instead of disappearing.
- **T7 — routes of the panel.** `GET /maestro/relay/peers`, `GET|PUT
  /maestro/relay/config`, `GET /maestro/relay/ledger`. The mutations **refuse**
  invalid values (unknown key, ceiling out of range, empty label, invalid hub)
  instead of correcting them; a broken ledger answers 503 and is never
  overwritten.
- **Host tests: 128/128**, stable over two consecutive runs.
- **Live proof** (after reload): `peers` → workspace *SC AI AutoTrader*
  (`via=registry`), peers **MT5** and **cTrader**, `hub=null`, ceilings 3/4,
  `storeProblem=null`; `config` → `workspaceKey=workspace:ca3ea5c7…`; `ledger` → 0
  relay. Real write tried with a value **identical to the default**
  (`maxHops: 3`), then cleaned up (`maxHops: null`): the file appeared with the only
  key of the real workspace, and a value out of range answered **400**.
- **Defect found by the tests, not by the user**: the reconstruction at boot passed
  `target.session` where `safeSession` already returns the session, so the reading
  of the log failed silently and the recovered relay was never answered. Fixed.
- **Defect found and fixed: the tests were writing into the file of the installation.**
  The first runs of the harness, not passing `relayStorePath`, wrote two
  synthetic records into the real ledger; the file contained **only** those and has been
  removed. Now every test host passes both paths inside the temporary
  folder (`configFor(name, storePath)`) and there is a guard that fails if a
  test host touches the ledger of the installation.
- **Why it matters for what follows**: any new test host must pass
  `relayStorePath`, otherwise it dirties the data of the user.

### Done and verified — T8, T10 (and state of T9, T11)

- **T8 — prompt context.** Every session of the workspace receives a context
  `maestro-workspace-peers` (order 121) registered **in its own scope**: it lists the
  peers with name, role, state and the hub marker, names the four tools,
  points to `workspace_peers` for the live list and requires asking the person
  when a name is unknown or ambiguous; the session designated as hub receives the
  coordination mandate. The text is **synchronous by contract** (the sections of
  prompt cannot wait), so it is composed into a cache and rebuilt
  when something that names the peers changes: `session/title`, an agent created or
  disposed, a `PUT` of configuration. A stale cache cannot mislead: the
  tools always read the live list.
  **Live proof**: the three sessions of the workspace *SC AI AutoTrader* have a
  notice of 462–469 characters; my session, whose workspace has no other
  sessions, has **0** — the rule "no peers, no noise" works.
- **T10 — docs, manifest, version.** Version **0.2.0**; `files` includes `lib` and
  excludes `docs/aegis` and `test`; `scripts.test` runs the harness; README and
  `locale/en.json` document both capabilities (table of the four tools,
  routes of the panel, limits of the relay, two distinct durable files, local trust
  boundary); **the development probe has been removed** and a guard in the
  check-bundle fails if a module puts it back.
  Verification: check bundle all green (including the new assertions on `files` and on the
  probe), host **127/127**, and live `relay/peers` 200, `relay/config` 200,
  `relay/probe` **404**, `session-directories` 200 (the existing feature intact).
- **T9 — not done.** The client ("Maestro…" item in the context menu of the workspace
  and panel) remains the only slice: it requires the probe on the client APIs
  (`contextMenu` families, slots and tokens) and a fresh context to write the
  panel without degrading it. The current client is **intact**: the control
  Directories and its panel keep working.
- **T11 — partially done.** The automatic parts are green (harness, live routes,
  regression on the directories). Missing: the **full cycle with a live sender**
  (the answer that wakes the requester) and the visual round, which require the
  participation of the person on two real sessions.

### Not yet verified

- The end-to-end cycle with a live sender: acceptance criterion of T11.
- The writing of the ledger during a live delivery has not yet been observed
  (it is covered by the tests and by the routes).
- `peer_changes` and `attach_changes` read the whole log to find the last
  `workspace/changes`: correct, not cheap on very large sessions.
- No visual verification of the client panel: it does not exist yet.

### T9 — operational brief (Host done, client to write)

**Host: done.** The three routes now accept `workspaceId` **or** `sessionId`
(`panelScope` in `lib/relay.js`), because the panel opens from the line of the
workspace, which is not a session. `peerCatalogue` excludes the caller;
`workspaceCatalogue` (in `lib/peers.js`) lists **all** the members, and that is what the
panel needs. Verified: harness **130/130** and live
`GET /maestro/relay/peers?workspaceId=<id>` → `ok`, **3 peer**, title *SC AI
AutoTrader*; a nonexistent `workspaceId` → 404; `PUT /maestro/relay/config` with
`workspaceId` writes the right record.

**Client: to write, with these facts already probed** (no need to re-probe them):

- the client service is **`ctx.contextMenus`** (`ctx.provide('contextMenus', …)` in
  `dsh-client-ui-context-menu/src/client/index.ts:134`), so the `inject` of the client
  bundle must name it next to `slots`; read it with `ctx.get('contextMenus')`
  to degrade instead of breaking if it is missing.
- `contextMenus.register({ id, target, order, observe?, resolve })` where
  `target: 'workspace'` and `resolve(target, signal)` returns `MenuAction[]`.
- the target of the family `workspace` is
  `{ workspaceId, path, displayTitle }`
  (`dsh-client-ui-workspace/src/client/contract/slots.ts:60-65`).
- `MenuAction` is `{ id, label, icon?: { key, src? }, disabled?, danger?, run?() }`
  (`dsh-client-ui-context-menu/src/client/types.ts:78-84`); the icon is an existing
  key among the glyphs of the menu.
- the routes for the panel are `PEERS_ROUTE`, `CONFIG_ROUTE`, `LEDGER_ROUTE`
  (exported by `lib/relay.js`) and accept `?workspaceId=`; `PUT` accepts
  `{ workspaceId, hub?, labels?, settings? }` with `labels` that **replaces**
  the whole map.

**To deliver**: a “Maestro…” item (id `maestro.relay.open`, order ~120) that opens
a `shell.overlay` panel with the list of the members (name, role, live, hub), the
fields for name and role, the choice of the hub, the three ceilings, the ledger of the last
relays, the discipline already used by the Directories panel (`aria-modal`, focus trap,
focus restore, reset on close, only theme tokens, EN+IT dictionaries) and the
new keys in `locale/en.json`. Verification: client `cordis_inspect` for the occupied
slot, harness of the check-bundle, and visual round — which the user must watch.

### Declared side effects on data of the user

In T2 **one** request labelled as a technical proof was delivered to the
session `session-4801599a…` (cAlgo/cTrader) of the workspace *SC AI AutoTrader*,
which ran a turn to answer `OK`. No file was modified in
that workspace. The patch file of the profile was restored to 1263 bytes.

---

## Amendment 2026-11-27 (evening) — retirement of the name layer

At the request of the user the panel no longer introduces a second name: **the
session is addressed by its title**, which is already the identity that the person
sees in the sidebar, and the **role field has been retired**. Consequences,
applied here and not in the plan above (which remains the record of the first delivery):

- `labels` no longer exists in the schema of the durable file: the reader **ignores**
  the map left by previous versions, the first subsequent save removes it
  from disk, and `readConfigPatch` **refuses** the retired key instead of
  accepting it silently.
- `entryFor`/`describePeer`/`composeNotice`/`nameOf` use the title only (with
  the short id as a fallback until a title exists), and the resolution stays
  exact on the name, then on the id, then on a unique substring.
- The panel shows title, short id, state and the choice of the hub; the short id now
  drops the prefix `session-`, which by itself distinguished nothing.
- The hub, the ceilings and the ledger stay unchanged: they are the only configuration that
  the person writes.

Verification: harness `check-bundle`, **133/133** host checks (including the refusal
of the retired key and the loading of a file that still contains it), and a
static check of classes/texts of the client.

### Amendment 2026-11-27 (evening, second) — default hub

The hub is no longer configured: if the person does not choose one, **the hub is the
first session created in the workspace**. The registry keeps `sessionIds` in display
order and prepends the session when it joins (verified in
`dsh-workspace/src/entity.ts`), so "the first created" is **the last entry**
of the list. The saved choice wins as long as that session is still a member;
if it has left the workspace we fall back on the default. The resolution lives in
`effectiveHub` (`lib/peers.js`) and is the only place: it is used by the notice, the four
tools, the route of the peers and the reading of the configuration, so the
panel already shows selected the hub that really counts.

### Amendment 2026-11-27 (evening, third) — delivery starts the session

Defect observed in use: the hub, tasked with giving instructions to the session
"Web", did not delegate and did the work itself. Cause: the path of delivery
stopped on `isLive()` — the agent in memory — **before** asking the
`sessionController`, and answered `peer-not-live`. But the contract of the host says
`resolveAgent`: *"Resolve **or resume** one ordinary Session"*, and its typed error
has no "not live" case: the door in memory was not the right
condition for delivering. The gate was removed: now `resolveAgent` starts the
dormant session and the delivery succeeds, with `woken: true` in the result of the tool and
in the error message of the refused case. `peer_changes` remains the only tool
that starts nothing (it reads only an already open session, with the reason
`changes-not-loaded`, retiring `peer-not-live` which nobody produces any more).

The text of the notice and the descriptions of the tools now say that a session
that is not open is started when it is written to; the test harness models the real
controller (resolve-or-resume, with `agent/created` emitted), and the check
"a closed session is refused instead of woken" has become "it is
started and receives the relay". Verification: **140/140** host checks.

#### Probe outcome (removed)

The temporary probe in `client.js` registered, as the occupant of a keyed slot never
dispatched, whether the menu service existed **at the moment of the application**.
Readings: `warm` on every hot reapplication (reload of the profile) and **`cold`
on the first real start of the page**, that is, the hypothesized race really exists:
before the fix the item disappeared in that case. Probe removed, with a grep
that leaves no residue; the check of the bundle now demands the shape it expects
(`ctx.inject(['contextMenus'])`) and **refuses** the single read that caused the
defect, so the regression cannot come back silently.

---

## Amendment 4 - parallel fan-out (2026-11-30, version 0.3.0)

**Defect observed.** The hub of a workspace with three sessions asked each of them
for a check, but the requests went out **in series**: one, the answer, then the
next one.

**Cause, in two layers.** (1) The model used `ask_session`, which waits, once
per session. (2) Even grouping the calls into a single step, the driver of the
Harness would have serialized them anyway: `@deepseek-ai/dsh-tools/lib/pipeline.js`
treats a call as `parallel` **only** if the definition declares
`isConcurrencySafe` (omitting it, an exception or a value other than `true` means
`exclusive`), and the ceiling per step is `maxParallelToolCalls` of
`@deepseek-ai/dsh-agent-loop` (default **10**). The four tools of the relay declared
nothing.

**Decision.** Three parts, all in the relay.
1. Every definition is returned by `toolDefinitions` with
   `isConcurrencySafe: () => true` (a single map, so a tool added
   later cannot forget it). The two reads do not touch state; a delivery
   takes its own in-flight place **synchronously**.
2. The in-flight guard has become a reservation: before, the number
   of waiting relays was checked and the new `pending` was recorded only **after**
   the delivery, with an `await` in between, so two deliveries started in the same step could
   breach `relayMaxInFlight`. Now `countInFlight` and `deps.pending.set` are
   adjacent and synchronous, and the entry is removed if the construction of the message or
   the `followup` fail.
3. New tool **`ask_sessions`**: one call, up to 8 recipients with their
   own task, parallel delivery (`Promise.all` before every wait), a single
   timeout for the whole set and one result per session (`answered` | `pending` |
   `refused`). A wrong name is reported on its own entry and does not bring down the
   rest of the group.

The notice says the two forms: `ask_sessions` to gather everything and write a
single report, `tell_session` (one call per session, in the same step) to
report the answers as they come. The streaming case required no new tools,
because `tell_session` does not wait.

**Verification.** Host **151/151** (they were 140): among the new checks, "every tool
declares itself safe next to a sibling call", "delivery reaches all the
sessions before waiting for any answer", "a refused target does not stop
the group", "two deliveries in one step cannot both take the last place
in flight". The two key checks were proven **in the negative** on a copy of the
repo: without the declaration all five tools come out `undefined`, and
with an `await` between check and registration both deliveries succeed
(`["answered","answered"]`) instead of only one. Bundle **11/11**. On the running
process `cordis_inspect_query` (provider `Tool`) now lists `ask_sessions` with the
full schema and the updated descriptions: the reload of the Host side is real, not
only verified in isolated tests.

**Declared limit.** Every request of the group occupies its own place in flight:
a fan-out wider than `relayMaxInFlight` (default 4) is refused with
the indication to raise the limit from the panel. No real fan-out has been
launched on the sessions of the user: the first end-to-end run is his.

---

## Amendment 5 - the answer of a relay (2026-11-30, version 0.3.2)

**Defect.** In the workspace "Souffleur" the hub ("Team leader") asked the sessions
"Windows" and "Web" what their mandate was. The sessions really answered, in
their own turns (Windows: turns 40, 41, 42), but the hub received **for all three
requests the text of turn 1** of the session ("Read `AGENTS.md` (185 lines)...") and
concluded "NO MANDATE".

**Cause.** The ledger recorded correct `insertedSeq` (3576, 3584, 3592 = the real
splices), and replaying `answerFrom` on those values the turn comes out right (40, 41, 42). But
the pending is written into `deps.pending` **before** knowing the position, because
that write is the reservation of the place in flight introduced in the 0.3.0: the
placeholder was `insertedSeq: 0`, and `0` for `snapshotEvents` means "from the beginning of the
log". A tracked event of the session was therefore enough (an `assistant/message` or a
`step/end` of the turn already in progress) in the window between the write and the assignment
of the position: `progressFrom(session, 0)` found turn 1, saw it concluded and
`settleRelay` closed the relay with the text of that turn. The session was busy,
so the window appeared on every request; on a still session it did
not appear, and that is why in the workspace "SC AI AutoTrader" the correlation
was correct (#20 turn 3, #21 turn 6, #22 turn 33). Regression introduced by the
0.3.0, not a pre-existing defect.

**Repair (owner: the correlation of the relay).**
1. The pending is born in state `arming`, which the tracker ignores (`state !== 'waiting'`),
   and moves to `waiting` only when the position is known. The reservation of the place in
   flight stays atomic: `countInFlight` counts `waiting` and `arming`.
2. The placeholder is `null`, and `answerFrom`/`progressFrom` refuse a position that
   is not an integer: an unknown position is no longer "the beginning of the log".
3. A relay resumed from the ledger at a restart without a position is closed `expired`
   with reason `request-position-unknown`, instead of staying in flight forever.

**Verification.** Host **153/153** (they were 152). The reproduction is a new check: a
session with a turn 1 already closed, a tracked event emitted *inside* the delivery
(as a session that is working does) and then turn 2 with the real answer. Before
the repair the check failed with `answer: "first turn: no mandate
declared"`; now it returns "the real mandate". The check of the resume of the
ledger has been proven in the negative on a copy of the repo: without the guard the entry
stays `waiting`. Bundle 12/12.

**Declared limit.** The wrong answers already recorded stay in the ledger and in the
chats: the repair applies from the subsequent requests, no past answer is
rewritten.

---

## Amendment 6 - the route goes through the hub (2026-12-02, version 0.4.0)

**Defect observed.** The sessions talk to each other bypassing the team leader, and
these unrequested conversations interrupt the development flow.

**Evidence (real ledger).** 15 requests `Windows -> Web` in the workspace "Souffleur" and 7
`cTrader -> MT5` / `cTrader -> Web server` in "SC AI AutoTrader": in all 22 the hub is
neither of the two ends. In one case the sender even presents itself as "the hub" in the
text of the message. The pairs that look for each other are those that share
an interface, so the conversation arises from a real need but passes outside the
coordinator chosen by the person.

**Cause.** The rule existed only as text of the notice ("coordinate through the
designated hub"): no gate in the delivery. A model that decides to ask the
colleague found no obstacles - and `composeNotice` even invited it to "ask one of
them". It was not a code error but a gap between the promise and the implementation.

**Decision (of the user).** Default closed: the route goes through the hub.

**Repair (owner: the delivery).** Line key `relayHubOnly` (default
`true`); in `deliverRelay`, next to the guards of chain and of place in flight, a relay
passes only if the hub is at one of the two ends. The return leg is not a delivery and
stays intact. The notice follows the rule instead of contradicting it (to a member: "you can
address only the hub"; to the hub: "the others go through you"). A refusal is recorded
in the ledger with state `refused` and reason `not-through-hub`, so the attempt is seen
in the panel and does not interrupt any chat; the panel shows the label and the
explanation. The vocabulary of the states of the ledger goes from three to four values.

**Verification.** Host **159/159** (they were 153). The fixtures that prove the mesh now declare
`relayHubOnly: false`, which documents the open mode; the new checks prove the refusal
between members, the member that can write to the hub, the hub that can write to anyone, the
entry `refused` in the ledger and the two variants of the notice. The key check has been
proven in the negative on a copy of the repo: disabling the gate the request between two
members is delivered and three checks fail. Bundle 12/12 (the validation of the
Config accepts a boolean `relayHubOnly`, refuses the rest and has the closed default).

**Declared limit.** The plugin governs the relay: two sessions of the same project
can still exchange information with a shared file or a shell, and there is no gate
there. The closure applies from the requests after the reload of the plugin.

**Addition (same day).** The switch had to be per individual workspace, not
per deployment: `hubOnly` enters the map of the settings of the workspace (with
`SWITCHES` next to `LIMIT_RANGE` for the boolean values) and the panel exposes it as a
checkbox, while the line of config stays the default. In the same pass the patch of the
settings has become a real patch: it touches only the keys it names and a `null`
deletes exactly that key. Before it replaced the whole map, so turning on the
route from the panel would have deleted the numeric limits of the workspace - and, worse, a
`null` would have ended up *inside* the map, where `{...defaults, ...stored}` would have
brought it back as a value: `limits.hubOnly === true` false, that is, safety default lost
silently and route open again. Verification: host **166/166** (they were 159); the check
"deleting the switch leaves the other limits of that workspace alone" has been
proven in the negative by restoring the replacement, and three checks turned red,
including the one that demands the closed default after the `null`.

## Amendment 7 - the answer belongs to the turn that read it (2026-12-04, version 0.5.1)

**Symptom, from the workspace "SC AI AutoTrader".** The team leader asked MT5 three things
(relay #76, #78, #80; the last one a STOP ORDER of the owner) and received three
times the same text: the report of turn 27. The ledger reports `turn: 27` for all
three and the same `at` to the millisecond (1796293165818): a single `turn/end` closed three
relays. The log of MT5 shows what had really happened: the three messages were queued
in `agent/inbox/spliced` (seq 2563, 2590, 2656) while the session was inside turn 26
- which the owner interrupted (`turn/end`, `aborted`/`user`) - and then read one per
turn: 27 (#76), 28 (#78), 29 (#80). At turn 29 MT5 answered exactly `stopped`,
that is, the stop order had been executed; the plugin had however already closed it at
10:19:25 with the text of turn 27, before turn 29 existed.

**Cause.** `answerFrom`/`progressFrom` anchored the answer to the **first `turn/start`
after the position of the splice**. A request queued while the recipient is working
is read by a subsequent turn, and three requests queued behind the same turn
are read by three different turns: the first of those starts took all the
requests in the queue. It was not a problem of text: it was the correlation that was wrong,
so any text that had arrived afterwards ended up attributed to the wrong request.

**Fix - the owner is `lib/relay.js`.** The request is identified by **its
message**: the id that the splice carries with it and that the `user/message` produced by the queue
reports identical (`user/message` seq 2660/2690/2731 with the same ids as relay #76/#78/#80).
The turn that read the request is the one that contains that message; `answerFrom`
reads the last assistant text of that turn and `progressFrom` waits for its `turn/end`.
The position stays in the ledger as proof that the delivery happened, but it no longer decides
anything; `user/message` has entered among the tracked events, and a record that does not carry
even the identity of the message closes with `request-identity-unknown` instead of
staying in flight.

**Verification.** Host **168/168** (they were 166). The test bench now models the queue like the
real log (one request per turn, with the same id as the splice) and the production
case is a check of its own: three requests queued behind a turn in progress, the turn
interrupted, then three turns that read them. Proven in the negative by putting back the
positional rule: `["answer 4","answer 4","answer 4"]` come back and an `ask_session` receives
the text of the turn that had answered another request. The logs of the sessions are zstd
with concatenated frames: they were read with a decoder written for the occasion.

**Declared limit.** The fix concerns the reading of the answer, not the behaviour
of the team leader: a hub can still open dozens of new chains, and none of those
starts from a previous turn, so the discipline of the work (plan, perimeter, consultation
of the owner) remains a separate problem.

## Amendment 8 - the plan that the person approves (2026-12-04, version 0.6.0)

**What really happened.** In the workspace "SC AI AutoTrader" a question of the owner
("the EURUSD feed is still stuck, what is the problem?") became a programme of
research of 29 hours: 16 turns of the hub, 15 relay answers received, and no moment
in which the hub came back to ask. The owner had to stop everything twice and then
close the session. The plugin, in all this, had no limit tied to the
request: `maxHops` counts the steps of a chain, but every new question of the hub opened
a new chain with hop 1, so that ceiling never applied.

**The cause is not a bug, it is an absence.** The relay knew how to deliver, but not what
the work was serving: no durable object tied the requests of a session to the
request of the person. The owner asked for three things: that the team leader organise
a plan for itself, that it follow it rigorously, and that it not take initiatives without
consulting him.

**What was built.** The plan is a workspace object in the ledger (`plan`:
id, state, quoted request, steps, budget spent). The hub writes it with `relay_plan`
(new tool, registered for all the sessions: only the hub can deposit it) and the
person approves it from the panel, with two new routes (`GET`/`POST /maestro/relay/plan`).
The gate sits in `deliverRelay`, before the recipient is resolved or woken:

  - with no plan in force the hub delivers nothing (`plan-required`);
  - plan deposited and not decided: `plan-waiting-approval`;
  - plan approved: every relay of the hub must quote a step (`step: <n>`), one step is worth
    `PLAN_PER_STEP` = 2 relays and the plan is worth steps x 2;
  - the budget is consumed by the relays of the members too, so a spent plan stops the whole
    workspace and the coordinator must come back to the person;
  - a new request of the person closes the plan in force - the identity of the
    request is the id of its message - because that plan answered a question that
    no longer exists;
  - every refusal ends up in the ledger with its reason and interrupts no one;
  - the hub is notified of the decision with a message (form `notice`), so it does not have to
    ask anyone whether it can proceed.

The consumption of the budget is synchronous with the reservation in flight, for the same reason
for which the reservation is: two relays dispatched in the same step cannot both take
the last place of a step.

**Why like this and not just a ceiling.** A ceiling on the exchanges would have stopped the chain after
N without saying what the work was serving, and the team leader could have restarted with
a new question. The plan ties every request to an approved step, and the approval is
of the person: the switch is per workspace, like the route, and is on by default.

**Verification.** Host 189/189 (they were 168: 21 new checks), bundle 13/13. The dedicated
block runs on the **defaults of the plugin** (gate on) and proves: no plan -> refusal
recorded and nobody woken; plan deposited -> nothing until it is decided; the
tool cannot approve itself; the approval from the panel opens the delivery and
notifies the hub; a relay outside the plan, without a step or on a spent step is refused; the
shared budget stops the members too; a new word of the person closes the plan; a
refused plan authorises nothing; the switch per workspace turns the gate off. The
older fixtures run with `relayPlanGate: false`: a test that mixes route and plan
would prove neither.

**Declared limits.** The gate governs the relay: two sessions can still exchange
a file or a shell, and there is no gate there. The plugin cannot verify that the request
quoted in the plan is really that of the person: the one who approves checks it, and it is
exactly the point. And it cannot stop a session already at work: a queued order is
read when the queue reaches it.

## Amendment 9 - the person authorizes in the conversation (2026-12-04, version 0.7.0)

**What happened.** In the workspace *Souffleur* the hub filed a five-step plan (plan #3,
5 steps, budget 10). The person answered **"Procedi"** in the chat. The hub asked the
plugin for the plan's state, saw `proposed`, told the person "your approval has not
reached the channel: you need to click Approve in the relay panel", and sent nothing. The
gate was working exactly as built, and that is the defect: the only writer of an approval
was the panel, while the person was authorizing the work in the conversation - where they
had asked for it in the first place.

**Why it was worse than one lost click.** Any message from the person after a plan was
filed closed it (`plan-stale`); the hub then re-filed, which issued a new plan id and
reset the approval. Plan ids 1, 2 and 3 in that record are that loop: the person added a
note about Cloudflare email, the plan died, the hub re-filed with the note folded in, and
the approval the person had already given in words was thrown away again.

**The fix, at the owner.** The person's own message is the authorization; the plugin's
job is to check the one thing it can check. `relay_plan` gains `approve` and `close`:
`approve` is accepted only while the plan is `proposed`, and only when the person's last
message in the hub session is **not** the message the plan was filed against - a message
whose source says a person wrote it, which a relay can never be. The record keeps
`decidedBy` (`panel`, `chat` or `hub`) and `decidedFrom` (the person's message id), the
panel card says when the authorization came from the conversation, and the panel route
remains the only writer of a refusal. `planCheck` no longer closes an approved plan when
the person speaks again: the plan is bounded by its steps and its budget, the person can
close it from the panel, and a hub whose work has changed files a new plan, which needs a
fresh authorization. The `plan-stale` reason is retired; `plan-no-answer` and
`plan-missing` replace it.

**Verification.** Host 192/192 (were 189), bundle 13/13, `npm test` green. The new checks:
the hub cannot authorize a plan the person has not answered; the request that filed a plan
is not its authorization either; the person's word in the conversation authorizes it and
the relay then runs; an approved plan survives the next thing the person says and stops at
its budget; the hub may close a plan, and a plan the person refuses from the panel
authorizes nothing. On the live route the plan now carries `decidedBy`, which is how the
running profile is shown to hold this version.

**Limit declared.** The plugin cannot read intent: it knows the person spoke after the
plan, not that they said yes. A hub that records an authorization from a message that was
not one is possible; the person sees it in the panel and closes the plan with one click,
and the budget bounds what it costs. The alternative - the panel as the only writer - is
what produced this amendment.

## Amendment 10 - the plan announces itself where the person is looking (2026-12-04, version 0.8.0)

**What the person said.** "Ma guarda che ho dovuto scriverlo perche' non e' apparso nessun
pannello." The relay panel is opened from the workspace row's context menu, it never opens
by itself, and no text anywhere said so - not to the person, and not to the hub, which kept
answering "e' pronto nel pannello relay". Amendment 9 removed the dead end (the
conversation authorizes), but the panel stayed undiscoverable: the only place that can
*refuse* a plan was a window nobody could find.

**The fix.** A waiting plan announces itself in the conversation of the workspace it
belongs to: a bar in `conversation.input.dock`, the full-width seat above the composer,
with Approve, Refuse and Details - Details opening the same panel the context menu opens.
It is registered as `maestro-relay-plan` (order 40) and renders nothing when the plan is
absent, approved, refused or closed, or when the planning switch is off. It re-reads the
plan every 15 seconds, because the plan is filed by another session while this one is
open. `GET /maestro/relay/plan` now returns the workspace it resolved for a
session-scoped read (`workspaceOf`), which is what the bar decides by and opens the panel
with; and the hub's notice, the tool's note and its refusal hint now name the context-menu
path, so the model stops claiming a window appeared.

**Verification.** Bundle 14/14 (the new check: the dock registration, the session prop, and
the route naming the workspace), host 192/192, `npm test` green. The slot and its props
were read from the running page (`Slots.listSubTree` on `conversation.input.dock`: session
scope, `sessionId` among the standard props), not guessed. The host half is live in the
running profile; the bar needs the page reloaded once, because the Client half arrives with
the page.

**Limit declared.** The bar polls; it is not a push. Three open windows in one workspace
would poll three times. A client service that pushes the plan event belongs to a later
amendment, if the polling is ever felt.

## Amendment 11 - the plan is reviewed by a card in the conversation (2026-12-04, version 0.9.0)

**What the person said about Amendment 10.** "E' bruttissimo da vedere.. lol. Non si puo'
avere la scelta nella chat come accade quando il modello ti propone delle scelte
(direttamente in chat) prima di proseguire il task?" The bar above the composer worked - it
was the seat that was wrong. The choice belongs where the model asks for choices.

**What the platform already had.** `ctx.userQuestions` carries the platform's own review
surface: `AskUserQuestionItem.intent` has a `{ kind: 'plan-review', approve, callId? }`
variant, and `@deepseek-ai/dsh-client-ui-user-questions` presents it. Read from the
installed source, not guessed: `@deepseek-ai/dsh-tool-ask-user/src/index.ts` calls
`ctx.userQuestions.ask({ questions, agent: exec.agent, signal: exec.signal })` - no `wait`,
no `callId` - and awaits it inside the tool call; `@deepseek-ai/dsh-plan-mode` does the same
for `exit_plan_mode`, with the review intent and its own `exec.callId`. The
`wait`/`attachWait` machinery belongs to the newer timed variant, which the default
`tool-ask-user` row does not use.

**The fix.** Filing a plan awaits `ctx.userQuestions.ask` inside the `relay_plan` call, with
the review intent and the call's own abort signal: the card appears in the hub's
conversation, the hub's turn waits on the click, and the tool result carries the decision
back - so an approval starts the work in the same turn, with no notice, no second turn and
no polling. An answer that is not the approve option is a refusal, and any words the person
typed travel back to the hub in the tool result; a card that returns nothing naming the
question is not a decision, so the plan stays `proposed` and no refusal is recorded in the
person's name. A dismissal arrives as a failed ask and is treated the same way. Without a
`userQuestions` channel the tool falls back to the words path of Amendment 9. `decidedBy`
now records `review`, and the retired bar is asserted gone in the bundle check.

**Verification.** Host 198/198 (were 192), bundle 14/14, `npm test` green. The new checks
drive the card with a fake answerer: the question carries the review intent and the two
labels; nothing is delivered while it is open; approving opens the plan and the relay runs;
refusing carries the person's words back in the tool result; a dismissed ask leaves the plan
filed and nothing running.

**Limit declared.** The card is asked when a plan is filed, so a plan filed before this
version has none: it is decided in the panel, or the hub files it again. The turn waits on
the person, which is the platform's own behaviour for a review and for `ask_user_question` -
cancelling the turn takes the card back.

## Amendment 12 - the hub decides light things and the person sees them at the end (2026-12-04, version 0.10.0)

**What the person asked for.** "Se ci sono domande facili a cui il Team leader puo'
rispondere da solo che non fermi il processo. Fa quelle consigliate, si scrive da qualche
parte quali erano le domande e cosa ha scelto ed alla fine del processo le mostra all'utente
che decidera' se cambiarle o no. Naturalmente solo per questioni leggere come quelle
elencate nell'immagine allegata. Se sono decisioni importanti (tipo di struttura come
scegliere che tipo di DB usare) o che comunque che cambiano la struttura del progetto allora
si deve chiedere all'utente." The example: a `RequireZdr` switch that no longer decides
anything, and an `:online` web-search path that is implemented and never enabled - three
options each, one of them marked *consigliata*.

**The mechanism.** A new tool, `relay_decision`, carries a declared weight, because the
plugin cannot judge a decision's meaning but it can act on the caller's own classification:
`light` is recorded and taken (no card, no interruption); `structural` asks the person
immediately, in the hub's conversation, with the recommendation marked "(Recommended)" and
the alternatives offered, and records *their* answer. A decision the person answered is
stored already reviewed - there is nothing to show them later - while a light one keeps
`reviewedAt: null` until it has been shown. The decisions live in the workspace record
(`decisions`, bounded to 200), are listed in the relay panel with a dot while unsettled, and
are shown as a review card when the plan is closed or on `relay_decision` action `review`:
confirming closes them, anything else leaves them open and hands the person's words back to
the hub. The refusal for a spent plan now points at that moment, so the summary happens
where the work ends.

**Verification.** Host 204/204 (were 198), bundle 14/14, `npm test` green. New checks: a
light decision is recorded without asking anybody; a structural one is asked with
"(Recommended)" and the alternatives, and the answer recorded is the person's, not the
recommendation; closing the plan shows the one still open and confirming closes it; a review
with nothing open asks nothing. The tool count in both checks moved to seven.

**Limit declared.** The weight is the caller's declaration: a hub that marks a structural
decision as light is not stopped mechanically. What stops it is the end-of-work card and the
panel list - the person sees every light decision and can change it - and the tool
description states the boundary with the examples the person gave. Judging the decision
itself would need a model, and that is not this plugin's job.

## Amendment 13 - the relay window becomes four sections (2026-12-04, version 0.11.0)

**What the person saw.** A screenshot of the window: plan #3 as a request filling a screen and
a half as a single paragraph, then the steps as a numbered block, in one column that also held
the two switches, the decisions, the sessions and the ledger. Nothing in it was wrong and all
of it was readable, one screen at a time; the gate had become a document, and a document that
long is not checked.

**What changed.** Four sections, one at a time, in the order the person meets them. *Plan*:
state, budget and how it was authorized; the request folded to three lines behind *Show all*;
one row per step, opened on demand. *Sessions*: the hub choice. *Relays*: the ledger.
*Settings*: the two switches, and the line that says Save writes them. The decisions taken
alone fold under the plan, open by themselves while one is unreviewed, and a dot marks the
section that wants the person. The window still closes on the same *Save* and *Close*, and
opening it always starts on *Plan*, folded.

**Why sections alone were not the answer.** Tabs would have moved the wall behind a second
wall. The plan's own text had to lose its default size: the request is context, the steps are
what is being authorized, and a step is worth reading one at a time. Its row carries the
recipient, the first line of what it asks and the relays it has spent; the detail opens in a
box that scrolls on its own, so the window stops growing with the length of the plan.

**Verification.** Bundle 16/16, two of them new: the window has its sections and folds the
plan, both language blocks declare the same keys, and (inside the first) only one window
claims the fixed `.maestro-panel` class. The second one found real drift - the dictionaries
were compared by hand until now. Host 204/204 unchanged, `npm test` green.

The window itself was rendered, not guessed at: the stylesheet was lifted out of `client.js`
and applied to the live plan of the workspace (five steps, five decisions taken alone) with
headless Chrome, and measured. That is how the collision surfaced - the section container was
first called `maestro-panel`, a name the directories window already owns for a `position:
fixed` box, so the entire body of the relay window left the dialog's flow: a 560px dialog
with a 720px plan painted outside it and no height of its own. Nothing about it fails in a
test; it is only visible. The container is now `maestro-relay-pane`, and the check above keeps
the name from being borrowed again.

**Limit declared.** The rendering check runs against a copy of the stylesheet in a plain page,
not against the running application, so the theme tokens are approximated there and a defect
that comes only from the app shell would not appear. A step's text is free-form, so one very
long step still scrolls inside its own box, and nothing is paginated. Whether the request is
folded is decided by a length threshold (240 characters), not by measuring what is painted.

## Amendment 14 - the card speaks the person's language (2026-12-04, version 0.12.0)

**What the person saw.** A decision review card inside an Italian conversation: five Italian
questions, five Italian choices, and above them "The work needed 5 light decisions, taken
without stopping you. Do they stand?" with two English buttons. The data was already in their
language; only the frame was not.

**Why it drifted.** A card is two things. Its data - the quoted request, the steps, the
question, the options - is the hub's text, written in the person's language by construction.
Its frame - the heading, "Request:", the budget line, "Approve"/"Refuse" - is the plugin's own
prose, written as English literals when the plugin had no language at all. The panel's
localisation never reached it, because that dictionary lives in the Client half while the card
is built in the Host.

**Where the language comes from.** The hub declares it: `relay_plan` and `relay_decision` take
an optional `language` tag, and a filed plan stores the resolved value, so the end-of-work
review keeps speaking it however much later it happens. With nothing declared, the language is
read from the request the plan quotes - the person's own words, which the hub must quote - and
a text with no telltale word answers nothing instead of guessing. A declared language this
plugin does not write falls back to English, which is a stated choice rather than a guess.

**Why a detector at all.** Depending on the hub to remember a tag is the kind of promise that
produces this bug again. Detection cannot be wrong about a 1600-character Italian request, and
it answers "unknown" for "ok" rather than inventing a language; the declared tag then wins
whenever the text is genuinely ambiguous and the hub is not.

**Verification.** Host 209/209 (were 204), bundle 17/17, `npm test` green. New checks: a card
follows the language of the request it quotes (Italian labels, Italian title, "Richiesta:"); the
label the card shows is the one that approves it; a declared language decides the card; a
declared language the plugin does not write falls back to English; the decisions review follows
the plan's language. Run against the live plan #3 - filed before any of this existed and
carrying no stored language - the detector answers `it` and the card reads "Approvi il piano #3
e il team leader parte? (5 passi, 6 relay)".

**Limit declared.** Two languages ship. The detector is a short function-word list, so a text
that is mostly code, or one in a third language, answers nothing and the card falls back to
English. Only the frame is localised: the questions, the options the hub writes and the reasons
in brackets stay exactly as the hub wrote them - which is the point, because those are the
person's own subject matter, not the plugin's prose.

## Amendment 15 - how much initiative a sibling has (2026-12-04, version 0.13.0)

**What the person asked for.** "Il team leader ora comanda le sessioni molto meglio ma ancora
qualche volta le sessioni prendono iniziative per conto loro. Dovremmo mettere una combo nei
settings dove l'utente puo' scegliere il livello con cui le sessioni devono rispettare i
comandi del team leader e non prendere decisioni da sole. Come default metti il massimo."

**What a plugin can do about a model's initiative.** Two things, and it matters which one is
which. It owns the **prompt**: the notice the session reads before it acts, which is where a
model decides what to do. And it owns the **tools**: what the relay refuses to carry, which is
the only part that holds when the prompt is skimmed. It cannot see a sibling's steps, stop its
turn, or audit whether it wandered inside its own work. So the level is both halves, and the
record says which half does what rather than claiming the whole.

**The levels.** `strict`, the default: a session that is not the hub may not start a relay of
its own (`obey-hub`), file a plan or record a decision (`obey-hub-plan`). Nothing is lost by
that, because the answer leg already carries whatever a member needs to say: a doubt, a
blocker or a choice travels back to the hub in its closing message. `balanced` is the mesh as
it was before the levels existed - a member may address the hub and take the light decisions of
its own work. `free` lets a sibling start work of its own. The choice is per workspace in the
*Settings* tab, with `relayObedience` as the deployment default, and the panel route is the
only writer, as with every other setting.

**Why the prompt carries the same level, twice.** The strict notice says two things the level
means: do exactly what was asked, and stop rather than choose. It also stops inviting decisions
it would then refuse - the paragraph about `relay_decision` is rewritten for a member at the
strict level, because one notice that says "take the light decisions yourself" next to a tool
that answers `obey-hub-plan` is worse than either half alone.

**Verification.** Host 216/216 (were 209), bundle 18/18, `npm test` green. New checks: at the
strict level a member starts nothing, not even a report, and a looser level lets it report to
the hub; a member neither plans nor decides while the hub still does; the strict sentence is in
the member's own prompt, and a change of level reaches that prompt; an unknown level is refused
by the route with `400`; the row config defaults to `strict` and rejects anything else; the
panel offers the three levels and saves the one chosen.

**Fixture note.** Most host fixtures now run at `balanced`, through the same helper that
already forced the plan gate off: they exercise the mesh and its guards, and a closed mesh
would prove the level instead. The strict default has its own block.

**Limit declared.** The prompt is guidance: a sibling can still spend its own turn badly, and
the plugin will not see it. What the level guarantees is narrower and worth stating plainly: a
member's own relay, plan and decision are refused, so an initiative cannot become work of
another session or a decision recorded as taken. Everything else about obedience is a
sentence in a prompt, and must be read as one.

## Amendment 16 - the plan is read where the person answers (2026-12-10, version 0.14.0)

**What the person saw.** The plan opened in the sidebar on the right while *Approve* sat in
the card in the middle of the conversation: two surfaces for one question, and the part that
needed reading was the one they were not looking at. They asked for a choice, with the card as
the default.

**What the platform actually offers.** `AskUserQuestionIntent` is a *presentation* intent, not
a protocol: its own documentation says an intent changes presentation and never the protocol.
`plan-review` is the client plugin's takeover: it renders the plan as a document in the side
panel and the card carries `t('plan.approve')` and a *Discuss* button, while the option labels
the caller sent are used only as tooltips. Without an intent, the same question renders as the
generic card, `detail` and options together — which is exactly the shape the decision review
card already had.

**What changed.** One word setting, `planCard`, per workspace with `relayPlanCard` as the
deployment default and `chat` as the default value. `chat` sends no intent: the request, the
steps and the budget arrive in the card beside *Approve* and *Refuse*. `sidebar` keeps the
platform's plan-review presentation. The id, the option labels and the way an answer is read
back are untouched — the choice moves where a document is drawn, which is the only thing the
intent was ever able to do.

**A second effect, worth naming.** The platform's plan-review card draws its own localized
label for the approve button and never ours, so at 0.12.0 the plan card still said *Approve* in
an Italian conversation while every other card said *Approva*. The generic card renders the
labels the caller sent, so the default now carries the card's own language too.

**Verification.** Host 217/217 (were 216), bundle 18/18, `npm test` green. New checks: a filed
plan asks with no presentation intent, its detail carrying the request and the budget; the
person can switch the workspace to the side panel and the same call then carries
`intent.kind: plan-review` with the localized approve label; the row config defaults to `chat`,
accepts `sidebar` and refuses anything else; the panel offers both.
`docs/screenshots/settings.png` was rendered again, so the README shows the control it
describes.

**Limit declared.** The side panel is the platform's surface: what it shows, how wide it is and
whether it can be dismissed are not this plugin's to decide, and a workspace that asks for it
inherits the platform's own labels on that card. The plugin chooses which of the two
presentations to request; it cannot draw either one itself.

## Amendment 17 - the plan card arrives with Approve chosen (2026-12-10, version 0.14.1)

**What the person asked for.** "Possiamo mettere la scelta 'Approva' selezionata di default?"

**What the platform allows.** The question item has no `default` field. Its composer, though,
preselects an option whose label ends with a recommended marker - `(Recommended)` or `（推荐）`,
case-insensitive - strips that marker from what the person reads, badges the option, and starts
the draft with it selected. In a single-select question only the **first** option is a
candidate, which is where the approve option already sits.

**What changed.** The approve option is sent as `Approve (Recommended)`, and the marker is
removed from the verdict: `bare(chosen) === strings.approve`. That tolerance is not cosmetic -
the platform returns the label it was handed, marker included, while the plan-review panel
passes the same label through, and a client that strips it would break a strict comparison.
Both surfaces, then, approve on either form.

**The trade the marker makes.** The gate was a deliberate click; it is now a deliberate
*Submit*, with yes as the preselected answer. That is the person's request, and it is the weaker
of the two: a stray Enter authorizes work. It is written down here because it is the kind of
change that reads as convenient now and as a hole later, and because the person asked for it
once and may want it back as a switch. It is not one: there is no setting for it.

**Verification.** Host 217/217, bundle 18/18, `npm test` green. The existing checks moved to the
new label (`Approve (Recommended),Refuse`, `Approva (Recommended),Rifiuta`); the approval check
now answers with the marker on it, and the Italian one answers with the bare label, so both
paths are exercised. The bundle check asserts the marker, its use on the approve option, and
the strip on the verdict.

**Limit declared.** The badge beside the option is the platform's own word, drawn in the
application's language, not in the card's: a card in Italian shows the platform's English
"Recommended" next to *Approva*. That is the same boundary as every other piece of platform
chrome, and it is the price of using its preselection at all.

## Amendment 18 - the preselection becomes a switch (2026-12-10, version 0.15.0)

**What the person said.** "Hai ragione.. meglio avere un interruttore cosi l'utente decide." The
note in amendment 17 - a stray Submit authorizes work - was accepted, and the answer is not to
take the convenience away but to let the person weigh it per workspace.

**What changed.** `planPreselect`, a boolean, joins the workspace switches, with
`relayPlanPreselect` as the deployment default. On - the default, because that is what was
asked for first - the approve option carries the platform's marker and the card opens with
*Approve* chosen. Off, the label is sent without the marker, so the platform preselects
nothing and the person selects an option before submitting. The verdict is read through the
marker on either path, so nothing about the answer changes when the switch moves: only whether
one is preselected for them.

**Why the default stays on.** Two requests met here, and the later one asks for control rather
than for a safer default. The person can clear the checkbox in the panel, or set
`relayPlanPreselect: false` for a deployment, and the gate is back to the deliberate click -
one switch, not a release.

**Verification.** Host 218/218 (were 217), bundle 18/18, `npm test` green. The new checks: the
row config defaults to the preselection, accepts `false` and refuses anything but a boolean; the
panel offers the switch and saves it; with the switch off a filed plan sends `Approve,Refuse`
with no marker on either label. A flaky guard was fixed in the same pass: the check that no
test host writes the installation ledger compared the file byte for byte, and the running
application writes that same file, so a live relay during a test run looked like a test host
writing it. It now compares the workspace keys - the real ones must survive and no workspace of
this suite may appear - which is the failure it was written to catch.

**Limit declared.** The switch decides only whether the approve option is preselected. The
badge beside it is the platform's, and the sidebar presentation has no selection at all: it is
one button, and this setting does nothing there.

## Amendment 19 - the hub is the row, not a line under it (2026-12-15, version 0.15.1)

**What the person said.** Three notes on a screenshot of the real window: "Metti il radio
button prima del titolo della sessione (sulla stessa riga)", "Se una sessione e' selezionata
fai comparire la scritta \"(Hub)\" in parte al titolo", "Se una sessione e' selezionata deve
avere un colore di sfondo diverso dalle altre".

**What changed.** The *Sessions* tab listed a session on two lines: the title with its short id
and its open/closed chip, then a radio and the word *Hub* beneath it. Every session repeated the
word, so the choice read as a paragraph of its own rather than as a property of the session it
belongs to. Now the row is one line - the radio, the title, the short id, the chip - and the
session that is the hub says `(Hub)` beside its title and carries a brand-tinted background and
border. The radio moves the hub the way the second line did; the label wraps both, so a click
anywhere on the row chooses that session. The accessible name of the radio is still
`<hub word>: <title>`, and no dictionary key was added: the marker reuses the existing
`relay.hub` word, so the two locales stay at key parity.

**Why the row and not an extra column.** The radio is the first thing read in the row and the
marker sits next to the name it describes, which is the shape the person asked for; the tint is
what makes the choice visible when the list is scanned rather than read. No behaviour moved:
the hub is still stored in the same workspace record, and the default - nothing pinned means the
first session created in the workspace - is unchanged.

**Verification.** Bundle 19/19 (were 18), host 218/218 unchanged, `npm test` green. The new
check reads `client.js` and asserts the one-line head, that the radio comes after it and before
the title, that the row of the hub is the one marked `is-hub`, that the `(Hub)` marker exists,
that the marked row carries its own `color-mix` background, and that the second line under the
session is gone. `docs/screenshots/sessions.png` was rendered again from the real client styles
with the new row.

**Limit declared.** The tint is the theme's brand colour mixed into the row background, so it
follows a theme change rather than fixing a colour; on a theme whose brand and surface colours
are very close the mark becomes subtle, and the `(Hub)` word is what still states the choice.

