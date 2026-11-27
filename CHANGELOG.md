# Changelog

Notable changes to `dsh-maestro`, following
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). `package.json`
carries the current version and the newest section below must match it; `npm test`
enforces that, and `AGENTS.md` states the policy.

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
