/**
 * Additional working directories per session (Host half).
 *
 * One session works in the directory its workspace gave it. This feature lets the
 * person add further directories to that session: each one is registered as a
 * session-scoped additional writable root through `ctx.sandboxPolicy`, and the
 * model is told about them through a dynamic prompt context.
 *
 * Ownership split: this module owns the per-session list and its storage; the
 * sandbox-policy service remains the owner of enforcement, and the session store
 * remains the owner of sessions. Grants are runtime-only by design, so they are
 * installed again on every `agent/created` (startup, resume, clear, compact).
 *
 * Limits that belong to the platform, not to this plugin: an extra root only
 * matters while the session runs under `workspace-write`, and on Windows only the
 * harness file tools honour it — confined processes keep their own permissions.
 *
 * @module @local/maestro/lib/directories
 */
import { lstat, readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { RequestError, createJsonFile, dshHomeDir, message, readJsonBody, send, sessionIdOf, warn } from './shared.js'

/** Browser-facing route the Client half calls with `fetch`. */
const ROUTE = '/maestro/session-directories'

/** Storage schema version written into the JSON file. */
const STORE_VERSION = 1

/** Name and order of the dynamic prompt context this feature contributes. */
const CONTEXT_NAME = 'maestro-additional-directories'
const CONTEXT_ORDER = 120

/**
 * Second route: the panel's own directory browser.
 *
 * The shipped browse capability is only composed where the native chooser is
 * unavailable, and the native chooser cannot be told where to start, so the
 * plugin serves its own listing to open at the session's directory on every host.
 */
const LIST_ROUTE = '/maestro/session-directories/list'

/** Third route: make one directory the session's working directory. */
const ACTION_ROUTE = '/maestro/session-directories/working-directory'

/** Directory entries returned for one level; more than this reports `truncated`. */
const LIST_LIMIT = 200

/** Where the durable list lives when the row config names no path. */
function defaultStorePath() {
  return join(dshHomeDir(), 'maestro', 'session-directories.json')
}

/** Read one stored session record; `null` reports a malformed one. */
function readRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const dirs = value.dirs
  if (!Array.isArray(dirs)) return null
  const clean = []
  for (const dir of dirs) {
    if (typeof dir !== 'string' || dir === '' || !isAbsolute(dir)) return null
    if (!clean.includes(dir)) clean.push(dir)
  }
  return clean
}

/**
 * The durable per-session list.
 *
 * Loading is lazy and memoized; a structurally unreadable file turns the store
 * read-only instead of being overwritten, so a bad file is never destroyed.
 * Writes are serialized and land through a temporary file plus rename.
 *
 * @param ctx - Plugin context, for logging.
 * @param file - Absolute path of the JSON store.
 * @returns The store handle.
 */
function createStore(ctx, file) {
  /** sessionId -> absolute directories */
  const sessions = new Map()
  const io = createJsonFile(file)
  let loaded = null

  /** Interpret the parsed file; anything this feature cannot trust condemns it. */
  function interpret(parsed) {
    if (parsed === null) return
    if (parsed.version !== STORE_VERSION) {
      io.condemn(`${file}: unsupported version ${JSON.stringify(parsed.version)}`)
      return
    }
    const raw = parsed.sessions
    if (raw === undefined) return
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      io.condemn(`${file}: "sessions" must be an object`)
      return
    }
    for (const [sessionId, value] of Object.entries(raw)) {
      const dirs = readRecord(value)
      if (dirs === null) {
        warn(ctx, `dropping malformed entry for session ${sessionId} in ${file}`)
        continue
      }
      if (dirs.length > 0) sessions.set(sessionId, dirs)
    }
  }

  /** Memoized load: the file is read and interpreted before any caller continues. */
  function load() {
    loaded ??= io.load().then(interpret)
    return loaded
  }

  /** The stored shape of the current list. */
  function body() {
    const stored = {}
    for (const [sessionId, dirs] of sessions) {
      if (dirs.length > 0) stored[sessionId] = { dirs, updatedAt: new Date().toISOString() }
    }
    return { version: STORE_VERSION, sessions: stored }
  }

  return {
    /** Load once; `agent/created` awaits this before installing anything. */
    load,
    /** Current directories of one session. */
    get(sessionId) {
      return [...(sessions.get(sessionId) ?? [])]
    },
    /** Sessions that currently hold a non-empty list. */
    ids() {
      return [...sessions.keys()]
    },
    /**
     * Replace one session's list durably.
     *
     * @param sessionId - Session whose list changes.
     * @param dirs - Canonical absolute directories.
     * @returns The stored list.
     */
    async set(sessionId, dirs) {
      await load()
      if (!io.writable()) {
        throw new RequestError(503, 'store-unavailable', io.problem())
      }
      if (dirs.length === 0) sessions.delete(sessionId)
      else sessions.set(sessionId, [...dirs])
      await io.persist(body())
      return [...dirs]
    },
    /** Why the store refuses writes, or `null` when it accepts them. */
    problem() {
      return io.problem()
    },
  }
}

/** Whether the directory exists right now. */
async function directoryExists(directory) {
  try {
    const stats = await lstat(directory)
    return stats.isDirectory()
  } catch {
    return false
  }
}

/** The parent of one absolute path, or `null` at a filesystem root. */
function parentDirectoryOf(directory) {
  if (typeof directory !== 'string' || directory === '') return null
  const normalized = directory.replace(/[\\/]+$/, '')
  const cut = Math.max(normalized.lastIndexOf('\\'), normalized.lastIndexOf('/'))
  if (cut < 0) return null
  const parent = normalized.slice(0, cut)
  if (parent === '') return null
  if (/^[A-Za-z]:$/.test(parent)) return `${parent}\\`
  return parent
}

/**
 * List one directory level for the panel's browser.
 *
 * Only directories are returned (a symlink that resolves to a directory counts),
 * because every entry is a place the person can pick. An absent path lists the
 * home directory, matching the shipped browser's contract.
 *
 * @param requested - Absolute directory to list, or `null` for the home directory.
 * @returns The level with its resolved path, its parent, and up to {@link LIST_LIMIT} entries.
 * @throws {RequestError} When the path is relative, unreadable, or not a directory.
 */
async function listDirectories(requested) {
  if (requested !== null && requested !== '' && !isAbsolute(requested)) {
    throw new RequestError(400, 'not-absolute', `"${requested}" is not an absolute path`)
  }
  const directory = requested === null || requested === '' ? homedir() : requested
  let stats
  try {
    stats = await lstat(directory)
    if (stats.isSymbolicLink()) stats = await stat(directory)
  } catch (error) {
    throw new RequestError(404, 'directory-unreadable', `"${directory}" cannot be read: ${message(error)}`)
  }
  if (!stats.isDirectory()) {
    throw new RequestError(400, 'not-a-directory', `"${directory}" is not a directory`)
  }
  let children
  try {
    children = await readdir(directory, { withFileTypes: true })
  } catch (error) {
    throw new RequestError(403, 'directory-unreadable', `"${directory}" cannot be listed: ${message(error)}`)
  }
  const names = []
  for (const child of children) {
    if (child.isDirectory()) names.push(child.name)
    else if (child.isSymbolicLink()) {
      try {
        const target = await stat(join(directory, child.name))
        if (target.isDirectory()) names.push(child.name)
      } catch {
        // A dangling symlink is not a place to work in.
      }
    }
  }
  names.sort((left, right) => left.localeCompare(right, undefined, { sensitivity: 'base' }))
  const resolved = await realpath(directory).catch(() => directory)
  return {
    path: resolved,
    parent: parentDirectoryOf(resolved),
    truncated: names.length > LIST_LIMIT,
    entries: names.slice(0, LIST_LIMIT).map((name) => ({
      name,
      path: join(resolved, name),
      hidden: name.startsWith('.'),
    })),
  }
}

/**
 * Canonicalize one requested directory.
 *
 * Symlinks are resolved here because the enforcement layer rejects symlinked
 * roots on every call: storing the target keeps the grant effective and makes two
 * spellings of one directory compare equal.
 *
 * @param input - Raw path from the request.
 * @returns The canonical absolute directory.
 * @throws {RequestError} When the path is unusable.
 */
async function canonicalDirectory(input) {
  if (typeof input !== 'string' || input.trim() === '') {
    throw new RequestError(400, 'bad-path', 'each directory must be a non-empty string')
  }
  const raw = input.trim()
  if (!isAbsolute(raw)) {
    throw new RequestError(400, 'not-absolute', `"${raw}" is not an absolute path`)
  }
  let canonical
  try {
    canonical = await realpath(raw)
  } catch (error) {
    throw new RequestError(400, 'unusable-path', `"${raw}" cannot be resolved: ${message(error)}`)
  }
  let stats
  try {
    stats = await lstat(canonical)
  } catch (error) {
    throw new RequestError(400, 'unusable-path', `"${canonical}" cannot be inspected: ${message(error)}`)
  }
  if (!stats.isDirectory()) {
    throw new RequestError(400, 'not-a-directory', `"${canonical}" is not a directory`)
  }
  return canonical
}

/**
 * Install this session's grants and model context, replacing any previous set.
 *
 * The registration lives on the agent's own context when it has one, so agent
 * disposal removes it; the plugin also keeps the disposer so unloading the plugin
 * removes it first.
 *
 * @param ctx - Plugin context.
 * @param deps - Store, config, and the applied-session table.
 * @param agent - Live agent receiving the directories.
 * @param session - Its session, needed by the sandbox-policy service.
 * @param dirs - Canonical directories to grant.
 */
function install(ctx, deps, agent, session, dirs) {
  const previous = deps.applied.get(agent.id)
  if (previous !== undefined) {
    deps.applied.delete(agent.id)
    try {
      previous()
    } catch (error) {
      warn(ctx, `disposing the previous registration for ${agent.id} failed: ${message(error)}`)
    }
  }

  const actx = agent.ctx !== undefined && typeof agent.ctx.effect === 'function' ? agent.ctx : ctx
  // The notice must live in the agent's own scope: registered anywhere else it
  // would describe one session's directories inside another session's request.
  const promptHost = agent.ctx !== undefined
    && agent.ctx.systemPrompt !== undefined
    && typeof agent.ctx.systemPrompt.context === 'function'
    ? agent.ctx.systemPrompt
    : null
  const disposers = []

  const dispose = actx.effect(() => {
    for (const dir of dirs) {
      try {
        disposers.push(ctx.sandboxPolicy.registerWritableRoot(session, dir))
      } catch (error) {
        warn(ctx, `"${dir}" cannot become writable for ${agent.id}: ${message(error)}`)
      }
    }
    if (deps.config.announceToModel && dirs.length > 0) {
      if (promptHost === null) {
        warn(ctx, `the model notice for ${agent.id} is unavailable: this agent exposes no scoped systemPrompt service`)
      } else {
        try {
          disposers.push(promptHost.context({
            name: CONTEXT_NAME,
            order: CONTEXT_ORDER,
            text: () => describeWorkingDirectories(ctx, deps, session),
          }))
        } catch (error) {
          warn(ctx, `the model context for ${agent.id} could not be registered: ${message(error)}`)
        }
      }
    }
    return () => {
      for (const disposer of disposers.splice(0).reverse()) {
        try {
          disposer()
        } catch (error) {
          warn(ctx, `removing a registration for ${agent.id} failed: ${message(error)}`)
        }
      }
    }
  }, 'maestro-session-directories: session grants')

  deps.applied.set(agent.id, dispose)
}

/** The session's current working directory: where a directory chooser starts. */
function currentDirectoryOf(ctx, session) {
  try {
    return ctx.workingDirectory.get(session)
  } catch (error) {
    warn(ctx, `reading the working directory of ${session.id} failed: ${message(error)}`)
  }
  return typeof session.header?.cwd === 'string' ? session.header.cwd : null
}

/** Last path segment, used to name a directory in the model notice. */
function leafOf(directory) {
  const parts = directory.replace(/[\\/]+$/, '').split(/[\\/]/)
  return parts[parts.length - 1] ?? directory
}

/**
 * What the model is told about this session's directories; empty means nothing.
 *
 * The notice carries the resolution rule as well as the paths: a relative path
 * resolves against the session's working directory, so a name that exists in more
 * than one of these directories is ambiguous and must be asked about, not guessed.
 *
 * @param ctx - Plugin context.
 * @param deps - Store and config.
 * @param session - Session whose directories are described.
 * @returns The context text, or an empty string when nothing is granted.
 */
function describeWorkingDirectories(ctx, deps, session) {
  const dirs = deps.store.get(session.id)
  if (dirs.length === 0) return ''
  const headerCwd = typeof session.header?.cwd === 'string' ? session.header.cwd : null
  const working = currentDirectoryOf(ctx, session) ?? headerCwd
  const labels = new Map()
  const taken = new Set(working === null ? [] : [leafOf(working)])
  for (const dir of dirs) {
    let label = leafOf(dir)
    if (taken.has(label)) {
      const parts = dir.replace(/[\\/]+$/, '').split(/[\\/]/)
      label = parts.slice(-2).join('/') || label
    }
    taken.add(label)
    labels.set(dir, label)
  }
  const lines = [
    'Working directories for this session:',
    working === null
      ? '- the project directory (the working directory)'
      : `- ${working} (working directory: relative paths resolve here)`,
    ...dirs.map((dir) => `- ${dir} — "${labels.get(dir)}" (additional directory)`),
    'Reach an additional directory with its absolute path; a relative path always resolves against the working directory.',
    'If a name the person mentions exists in more than one of these directories — for example a "docs" folder — say which one you read and ask which they meant before concluding.',
  ]
  // The notice must not promise writability the current mode does not grant.
  let mode = null
  try {
    mode = ctx.sandboxPolicy.overrideOf(session) ?? ctx.sandboxPolicy.defaultMode
  } catch (error) {
    warn(ctx, `reading the access mode of ${session.id} failed: ${message(error)}`)
  }
  if (mode === 'workspace-write') {
    lines.push('Write inside those additional directories freely; writes anywhere else stay subject to the file sandbox.')
  } else if (mode === 'read-only') {
    lines.push('This session is in Read only mode: writes are denied everywhere, including those additional directories.')
  } else if (mode === 'danger-full-access') {
    lines.push('This session is in Full access mode: no sandbox boundary applies anywhere.')
  } else {
    lines.push(`The access mode of this session could not be read (${String(mode)}), so no writability is promised here.`)
  }
  return lines.join('\n')
}

/**
 * Install the working-directory feature: durable store, three browser routes, and
 * per-agent installation.
 *
 * @param ctx - Plugin context.
 * @param config - Normalized row config.
 */
export function applyDirectories(ctx, config) {
  const file = config.storePath ?? defaultStorePath()
  const store = createStore(ctx, file)
  const deps = { store, config, applied: new Map() }

  // Load early so a live agent's context is complete, and so a broken file is
  // reported once at startup instead of on the first click.
  void store.load().then(() => {
    const problem = store.problem()
    if (problem !== null) warn(ctx, `${problem} — the list is read-only until it is repaired`)
  }).catch((error) => warn(ctx, `loading ${file} failed: ${message(error)}`))

  // A plugin reload, or an install into a profile that is already running, must
  // adopt the sessions that are live right now: their grants are runtime-only and
  // they never see `agent/created` again.
  void store.load().then(() => {
    for (const agent of ctx.agents.list()) {
      const session = ctx.sessions.get(agent.id)
      if (session === undefined) continue
      try {
        install(ctx, deps, agent, session, store.get(agent.id))
      } catch (error) {
        warn(ctx, `adopting the live session ${agent.id} failed: ${message(error)}`)
      }
    }
  }).catch((error) => warn(ctx, `adopting live sessions failed: ${message(error)}`))

  ctx.on('agent/created', async ({ agent, source }) => {
    const session = ctx.sessions.get(agent.id)
    if (session === undefined) {
      warn(ctx, `no live session for ${agent.id}; skipping directory installation`)
      return
    }
    await store.load()
    let dirs = store.get(agent.id)
    if (dirs.length === 0 && source === 'startup') {
      const parentId = session.header?.parentSession
      const origin = session.header?.origin
      // A user fork continues the parent's work; a subagent is a separate
      // decision by the host, so it never inherits a widened write boundary.
      if (typeof parentId === 'string' && origin !== 'subagent') {
        const inherited = store.get(parentId)
        if (inherited.length > 0) {
          try {
            dirs = await store.set(agent.id, inherited)
          } catch (error) {
            warn(ctx, `inheriting directories into ${agent.id} failed: ${message(error)}`)
            dirs = inherited
          }
        }
      }
    }
    install(ctx, deps, agent, session, dirs)
  })

  ctx.on('agent/disposed', ({ agent }) => {
    const dispose = deps.applied.get(agent.id)
    if (dispose === undefined) return
    deps.applied.delete(agent.id)
    try {
      dispose()
    } catch (error) {
      warn(ctx, `disposing ${agent.id} failed: ${message(error)}`)
    }
  })

  // Plugin unload owns everything it registered on other contexts.
  ctx.effect(() => () => {
    for (const [sessionId, dispose] of deps.applied) {
      try {
        dispose()
      } catch (error) {
        warn(ctx, `disposing ${sessionId} on unload failed: ${message(error)}`)
      }
    }
    deps.applied.clear()
  }, 'maestro-session-directories: unload')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE,
    handler: async (req, res) => {
      try {
        const url = new URL(typeof req.url === 'string' ? req.url : '/', 'http://127.0.0.1')
        if (req.method === 'GET' || req.method === 'HEAD') {
          const sessionId = sessionIdOf(url.searchParams.get('sessionId'))
          const session = ctx.sessions.get(sessionId)
          const dirs = store.get(sessionId)
          const checked = []
          for (const dir of dirs) checked.push({ path: dir, exists: await directoryExists(dir) })
          const mode = session === undefined
            ? null
            : ctx.sandboxPolicy.overrideOf(session) ?? ctx.sandboxPolicy.defaultMode
          const payload = {
            ok: true,
            value: {
              sessionId,
              dirs: checked,
              limit: config.maxDirectories,
              live: session !== undefined,
              mode,
              effective: mode === 'workspace-write',
              projectRoot: session === undefined ? null : currentDirectoryOf(ctx, session),
              storeProblem: store.problem(),
            },
          }
          const body = JSON.stringify(payload)
          res.writeHead(200, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
            'content-length': Buffer.byteLength(body),
          })
          res.end(req.method === 'HEAD' ? undefined : body)
          return
        }
        if (req.method !== 'PUT') {
          throw new RequestError(405, 'method-not-allowed', 'GET and PUT are the supported methods')
        }
        const body = await readJsonBody(req)
        const sessionId = sessionIdOf(body?.sessionId)
        if (!Array.isArray(body?.dirs)) {
          throw new RequestError(400, 'bad-request', '"dirs" must be a list of absolute paths')
        }
        if (body.dirs.length > config.maxDirectories) {
          throw new RequestError(400, 'too-many', `at most ${config.maxDirectories} directories per session`)
        }
        const dirs = []
        for (const entry of body.dirs) {
          const canonical = await canonicalDirectory(entry)
          if (!dirs.includes(canonical)) dirs.push(canonical)
        }
        const stored = await store.set(sessionId, dirs)

        const agent = ctx.agents.get(sessionId)
        const session = ctx.sessions.get(sessionId)
        if (agent !== undefined && session !== undefined) install(ctx, deps, agent, session, stored)
        else {
          const pending = deps.applied.get(sessionId)
          if (pending !== undefined) {
            deps.applied.delete(sessionId)
            try {
              pending()
            } catch (error) {
              warn(ctx, `disposing ${sessionId} failed: ${message(error)}`)
            }
          }
        }

        const mode = session === undefined
          ? null
          : ctx.sandboxPolicy.overrideOf(session) ?? ctx.sandboxPolicy.defaultMode
        send(res, 200, {
          ok: true,
          value: {
            sessionId,
            dirs: stored.map((dir) => ({ path: dir, exists: true })),
            limit: config.maxDirectories,
            live: session !== undefined,
            mode,
            effective: mode === 'workspace-write',
            projectRoot: session === undefined ? null : currentDirectoryOf(ctx, session),
            storeProblem: store.problem(),
          },
        })
      } catch (error) {
        send(res, error instanceof RequestError ? error.status : 500, {
          ok: false,
          error: {
            code: error instanceof RequestError ? error.code : 'internal',
            message: message(error),
          },
        })
      }
    },
  }), `maestro-session-directories: ${ROUTE} route`)

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: LIST_ROUTE,
    handler: async (req, res) => {
      try {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          throw new RequestError(405, 'method-not-allowed', 'GET is the supported method')
        }
        const url = new URL(typeof req.url === 'string' ? req.url : '/', 'http://127.0.0.1')
        send(res, 200, { ok: true, value: await listDirectories(url.searchParams.get('path')) })
      } catch (error) {
        send(res, error instanceof RequestError ? error.status : 500, {
          ok: false,
          error: {
            code: error instanceof RequestError ? error.code : 'internal',
            message: message(error),
          },
        })
      }
    },
  }), `maestro-session-directories: ${LIST_ROUTE} route`)

  // The session's working directory is what relative paths resolve against, and
  // the Harness already owns that word: this route only drives the existing
  // working-directory service for a live session, on the person's request.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ACTION_ROUTE,
    handler: async (req, res) => {
      try {
        if (req.method !== 'POST') {
          throw new RequestError(405, 'method-not-allowed', 'POST is the supported method')
        }
        const body = await readJsonBody(req)
        const sessionId = sessionIdOf(body?.sessionId)
        const directory = await canonicalDirectory(body?.path)
        const agent = ctx.agents.get(sessionId)
        if (agent === undefined) {
          throw new RequestError(409, 'session-not-running', 'the session must be running to change its working directory')
        }
        let working
        try {
          working = await ctx.workingDirectory.set(agent, directory)
        } catch (error) {
          throw new RequestError(400, 'working-directory-refused', message(error))
        }
        send(res, 200, { ok: true, value: { sessionId, workingDirectory: working } })
      } catch (error) {
        send(res, error instanceof RequestError ? error.status : 500, {
          ok: false,
          error: {
            code: error instanceof RequestError ? error.code : 'internal',
            message: message(error),
          },
        })
      }
    },
  }), `maestro-session-directories: ${ACTION_ROUTE} route`)
}
