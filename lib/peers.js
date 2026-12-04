/**
 * Who the sibling sessions of a workspace are, and what to call them.
 *
 * A relay is addressed by name, so this module owns the two facts a caller needs:
 * which sessions share the caller's workspace, and what each one is called. The
 * workspace registry is the authority for membership; the durable `session/title`
 * event is the authority for a name, and the id is the fallback while a session
 * has no title yet.
 *
 * Nothing here wakes anybody: the catalogue is a read.
 *
 * @module dsh-maestro/lib/peers
 */
import { optional, warn } from './shared.js'

const TAG = 'maestro-relay'

/** How long a folded title stays fresh before it is folded again. */
const TITLE_TTL_MS = 30_000

/** How long a title that did not exist yet is remembered, before asking again. */
const NAMELESS_TTL_MS = 3_000

/** Short name for a session id, used while a session has no title yet. */
export function shortId(sessionId) {
  const text = String(sessionId ?? '')
  const parts = text.split('-')
  return parts.length > 1 ? parts.slice(1, 3).join('-') : text
}

/** Whether a session currently has a live Agent. */
export function isLive(ctx, sessionId) {
  try {
    return typeof ctx.agents?.get === 'function' && ctx.agents.get(sessionId) !== undefined
  } catch {
    return false
  }
}

/** The live session object behind an id, or `undefined`. */
function sessionOf(ctx, sessionId) {
  try {
    return typeof ctx.sessions?.get === 'function' ? ctx.sessions.get(sessionId) : undefined
  } catch {
    return undefined
  }
}

/**
 * The hub that applies to one workspace.
 *
 * The stored choice wins while that session is still a member. Otherwise the hub
 * is the first session created in the workspace, so the relay coordinates itself
 * and the person configures nothing. The registry keeps `sessionIds` in display
 * order and prepends a session when it attaches, so the first one created is the
 * LAST entry.
 *
 * @param workspace - The workspace shape, or `null`.
 * @param stored - The hub the person chose, or `null`.
 * @returns The session id that acts as hub, or `null` without members.
 */
export function effectiveHub(workspace, stored) {
  if (workspace === null || workspace === undefined) return null
  const members = Array.isArray(workspace.sessionIds) ? workspace.sessionIds : []
  if (typeof stored === 'string' && stored !== '' && members.includes(stored)) return stored
  return members.length === 0 ? null : members[members.length - 1]
}

/**
 * The workspace that accounts this session.
 *
 * The registry is the authority: an accounted session is listed by the workspace
 * whose `sessionIds` contains it. When the registry is absent — a composition
 * without the workspace plugin — the same `header.cwd` groups live sessions, which
 * is weaker: two workspaces may share one directory, and closed sessions cannot be
 * enumerated at all. `via` reports which rule answered.
 *
 * @param ctx - Plugin context.
 * @param sessionId - Session to place.
 * @returns The workspace shape, or `null` when the session belongs to none.
 */
export function workspaceOf(ctx, sessionId) {
  const registry = optional(ctx, 'workspaceRegistry')
  if (registry !== undefined && typeof registry.list === 'function') {
    try {
      for (const workspace of registry.list()) {
        const ids = workspace?.sessionIds
        if (!Array.isArray(ids) || !ids.includes(sessionId)) continue
        return {
          id: workspace.id ?? null,
          title: workspace.title ?? null,
          path: workspace.path ?? null,
          sessionIds: [...ids],
          via: 'registry',
        }
      }
    } catch (error) {
      warn(ctx, `reading the workspace registry failed: ${String(error?.message ?? error)}`, TAG)
    }
  }
  return workspaceByDirectory(ctx, sessionId)
}

/** Weaker membership rule: the live sessions sharing one `header.cwd`. */
function workspaceByDirectory(ctx, sessionId) {
  const session = sessionOf(ctx, sessionId)
  const cwd = session?.header?.cwd
  if (typeof cwd !== 'string' || typeof ctx.sessions?.list !== 'function') return null
  let sessions = []
  try {
    sessions = ctx.sessions.list()
  } catch {
    return null
  }
  const sessionIds = []
  for (const candidate of sessions) {
    if (candidate?.header?.cwd === cwd) sessionIds.push(candidate.id)
  }
  if (sessionIds.length < 2) return null
  return { id: null, title: null, path: cwd, sessionIds, via: 'directory' }
}

/** Latest `session/title` text in one event list, or `null`. */
function foldTitle(events) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'session/title') continue
    const title = event.data?.title
    if (typeof title === 'string' && title !== '') return title
  }
  return null
}

/**
 * The title a session is known by.
 *
 * A live session is folded through the title service, which is the owner of the
 * projection vocabulary. A closed session is read from durable storage through the
 * session-query service when it is mounted; anything else reports no title and the
 * caller falls back to a short id.
 *
 * @param ctx - Plugin context.
 * @param sessionId - Session to name.
 * @param cache - Per-session title cache, invalidated on `session/title`.
 * @returns The title, or `null`.
 */
export async function titleOf(ctx, sessionId, cache) {
  const cached = cache?.get(sessionId)
  if (cached !== undefined) {
    // A session that has no title yet is the normal state of a session that was just
    // started: the Harness names it a moment later. Caching that absence for the whole
    // TTL is what made a sibling unreachable by its title — the model addressed it by the
    // name it had read a second earlier and got `peer-unknown` — so a missing title is
    // remembered only briefly, and the catalogue comes back for it.
    const ttl = cached.title === null || cached.title === undefined ? NAMELESS_TTL_MS : TITLE_TTL_MS
    if (Date.now() - cached.at < ttl) return cached.title
  }
  let title = null
  const live = sessionOf(ctx, sessionId)
  if (live !== undefined) {
    const service = optional(ctx, 'sessionTitle')
    if (service !== undefined && typeof service.get === 'function') {
      try {
        title = service.get(live)?.title ?? null
      } catch (error) {
        warn(ctx, `reading the title of ${sessionId} failed: ${String(error?.message ?? error)}`, TAG)
      }
    }
    if (title === null) {
      try {
        title = foldTitle(live.snapshotEvents(0))
      } catch {
        title = null
      }
    }
  } else {
    title = await storedTitle(ctx, sessionId)
  }
  cache?.set(sessionId, { title, at: Date.now() })
  return title
}

/** Title of a session that is not live, read from durable storage. */
async function storedTitle(ctx, sessionId) {
  const query = optional(ctx, 'sessionQuery')
  if (query === undefined || typeof query.observeSession !== 'function') return null
  try {
    const observation = await query.observeSession(sessionId, { signal: undefined })
    const events = Array.isArray(observation?.events) ? observation.events : []
    return foldTitle(events)
  } catch {
    return null
  }
}

/** One catalogue entry for a session. */
async function entryFor(ctx, id, options) {
  const title = await titleOf(ctx, id, options.cache)
  return {
    sessionId: id,
    name: title ?? shortId(id),
    title,
    live: isLive(ctx, id),
    hub: options.hubSessionId !== undefined && options.hubSessionId !== null
      ? options.hubSessionId === id
      : false,
  }
}

/**
 * Every accounted session of one workspace, including a caller if it is a member.
 *
 * The panel opens from the workspace row, which is not a session, so it needs the
 * whole membership rather than one session's view of its siblings.
 *
 * @param ctx - Plugin context.
 * @param workspace - The workspace shape to describe.
 * @param options - The designated hub and the title cache.
 * @returns The workspace and one entry per accounted session.
 */
export async function workspaceCatalogue(ctx, workspace, options = {}) {
  const entries = []
  for (const id of workspace.sessionIds) entries.push(await entryFor(ctx, id, options))
  return { workspace, entries }
}

/**
 * The sibling catalogue of one session's workspace.
 *
 * The caller is left out: a session cannot relay to itself. A closed sibling is
 * still listed, marked `live: false`, so a caller can tell the person which
 * session must be opened instead of guessing.
 *
 * @param ctx - Plugin context.
 * @param sessionId - The calling session.
 * @param options - The designated hub and the title cache.
 * @returns The workspace and its entries.
 */
export async function peerCatalogue(ctx, sessionId, options = {}) {
  const workspace = workspaceOf(ctx, sessionId)
  if (workspace === null) return { workspace: null, entries: [] }
  const entries = []
  for (const id of workspace.sessionIds) {
    if (id === sessionId) continue
    entries.push(await entryFor(ctx, id, options))
  }
  return { workspace, entries }
}

/**
 * Resolve one address to exactly one peer.
 *
 * Order: the exact name, then the exact session id, then a unique partial name.
 * Anything ambiguous is refused with the candidates, because choosing for the
 * caller would silently relay to the wrong session.
 *
 * @param entries - Catalogue entries.
 * @param address - Name or session id supplied by the caller.
 * @returns The entry, or a typed resolution failure.
 */
export function resolvePeer(entries, address) {
  const needle = typeof address === 'string' ? address.trim().toLowerCase() : ''
  if (needle === '') return { error: 'peer-unknown', candidates: [] }
  const byName = entries.filter((entry) => entry.name.toLowerCase() === needle)
  if (byName.length === 1) return { entry: byName[0] }
  if (byName.length > 1) return { error: 'peer-ambiguous', candidates: byName }
  const byId = entries.filter((entry) => entry.sessionId.toLowerCase() === needle)
  if (byId.length === 1) return { entry: byId[0] }
  if (byId.length > 1) return { error: 'peer-ambiguous', candidates: byId }
  const partial = entries.filter((entry) => entry.name.toLowerCase().includes(needle))
  if (partial.length === 1) return { entry: partial[0] }
  if (partial.length > 1) return { error: 'peer-ambiguous', candidates: partial }
  return { error: 'peer-unknown', candidates: [] }
}

/** A peer as the model sees it, without internal bookkeeping. */
export function describePeer(entry) {
  return {
    name: entry.name,
    sessionId: entry.sessionId,
    title: entry.title,
    live: entry.live,
    hub: entry.hub,
  }
}
