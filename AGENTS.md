# dsh-maestro — working agreement

Rules for anyone, person or agent, changing this repository. DeepSeek Harness
loads this file automatically as project instructions, so it applies to every
session opened in this folder.

## Language

Two languages, and they do not mix.

- **With the person: Italian.** They write Italian, and an answer in another language
  reads as evasion.
- **Everything else: English.** Commit subjects and bodies, tag names and their
  annotation text, code, identifiers, comments and doc comments, `CHANGELOG.md`,
  `README.md`, `docs/**` (`docs/aegis/**` included), the bundle's `en` locale, the
  GitHub description of the repository, and every word that leaves this machine: a
  pull request, an issue comment, a release note, a storefront entry.

A translated locale block is not prose: `locale/it.json` and the `it` block in
`client.js` are the product's own localisation, and they are meant to be Italian.

The reason is not style. This repository is public, so a commit message, a design note
or a test name is read by people who do not read Italian — and a history that switches
language halfway reads as a private project that leaked.

## Versioning is part of the change

`package.json` → `version` is the **single source of truth**. No other file in
this repository carries a plugin version, and nothing here publishes itself: the
number moves by hand, in the same commit as the change it describes.

Bump it whenever a change reaches shipped code — `index.js`, `client.js`,
`lib/**`, `locale/*.json`, `cordis.patch.yml`, `icon.svg`, or the `dsh` block of
`package.json`:

| What the change is | Bump | Examples |
| --- | --- | --- |
| The person must act on it | **major** | package renamed, tool or route removed or renamed, config key removed, stored shape broken |
| A new capability, still compatible | **minor** | new tool, new panel, new config key, new route |
| Same contract, better behaviour | **patch** | bug fix, copy, styling, an icon |

Not versioned, still committed: `README.md`, `docs/**`, `test/**`, `AGENTS.md`,
`LICENSE`, `.git*`. If a change has both a shipped part and a documentation part,
the shipped part decides the bump.

### The release checklist

1. Bump `version` in `package.json`. Semver, and never rewrite a number a
   storefront may already have served: fix forward.
2. Add a section at the **top** of `CHANGELOG.md`:
   `## [x.y.z] - YYYY-MM-DD`, then `### Added` / `### Changed` / `### Fixed` /
   `### Removed` lines saying what a user notices. The newest section must match
   `package.json`, and `npm test` fails when it does not.
3. `npm test` — `test/check-bundle.mjs` (manifest, bundle shape, release
   metadata) and `test/host-test.mjs` (the Host half, isolated). Both must pass.
4. Commit, with the version in the subject when it moved:
   `0.2.1: answer a relay whose target was closed`.
5. When the commit is pushed and meant to be installable, tag it:
   `git tag v0.2.1` and `git push origin main --tags`. An untagged commit is
   history; a tag is a release.
6. Nothing here is published automatically, and the number is not read from git:
   npm, or a catalog entry, sees what `package.json` says at that commit.

`engines.dsh` and `dsh.manifestVersion` are release decisions, not cosmetics:
`engines.dsh` must keep covering the Harness the profile actually runs, and
`manifestVersion` changes only with the bundle manifest format.

## The development loop

The `desktop` profile installs this package as a **link** to this folder, so the
profile reads the `package.json` in this repository directly.

- A version bump alone needs nothing in the profile: a `link:` dependency records
  no version. It shows up the next time the app reads the manifest.
- A **rename**, a new file the manifest must export, or a new dependency of the
  bundle does need a refresh: `pnpm install` in `%DSH_HOME%\profiles\desktop`.
  A stale directory or junction under that profile's `node_modules` has to be
  removed first, and it must be removed as a link — never with a recursive delete
  that would follow it into this repository.
- Editing the Host half reloads on its own. The Client half is served from a
  client bundle, and HMR ignores `node_modules`, so a **real write** to
  `%DSH_HOME%\profiles\desktop\cordis.patch.yml` is what reconciles the profile
  and re-imports it; a save-in-place that leaves the bytes unchanged does not.
- Verify on the running page and by reading the route results, not from logs
  alone. The GUI port changes on every restart: take it from the session context.

## Keep intact

- The relay grants nothing: delivery is text only, and the recipient keeps its
  own permissions and sandbox.
- The panel routes are the **only** writer of the person's configuration, and no
  relay can reach them. Relays never cross workspaces, and a subagent session is
  never addressable.
- The two stores stay two files (`session-directories.json`,
  `workspace-relay.json`): a broken ledger must not make the directory list
  unreadable.
- A retired or unknown configuration key is refused with `400`, never silently
  ignored, and stored records the plugin cannot parse leave the store read-only
  instead of overwriting it.

## Map

`README.md` is behaviour and the HTTP surface; `docs/DETAIL.md` is the one-line
detail page; `docs/aegis/**` is the private design record, excluded from the
package (`files` → `!docs/aegis`); `test/**` is the harness, also not shipped.
