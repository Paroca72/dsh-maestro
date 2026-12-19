/**
 * Isolated functional test of the Maestro Host half (index.js).
 *
 * The Harness services are stubbed: this proves the plugin's own contract
 * (validation, canonicalization, persistence, per-agent install/dispose, agent
 * scoping of the model notice, fork inheritance, store robustness). It does not
 * prove that the real sandbox honours a grant — that is the Harness's own
 * contract, verified separately in the running app.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** Bundle root under test: the first argument, else this repository. */
const bundle = process.argv[2] ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const root = path.join(os.tmpdir(), 'maestro-verify-' + process.pid)
const storeFile = path.join(root, 'state', 'session-directories.json')
const brokenStore = path.join(root, 'broken.json')

/**
 * Row config for one test host.
 *
 * Both durable files are placed inside the temporary root: a test that used the
 * default paths would write the installation's own ledger.
 *
 * @param name - Short host name used to name its ledger file.
 * @param storePath - The host's working-directory store.
 * @param extra - Row config this fixture needs on top, such as `relayHubOnly: false`
 *   for the fixtures that exercise the peer-to-peer mesh.
 * @returns The row config.
 */
function configFor(name, storePath, extra = {}) {
  // Fixtures are focused: the plan gate has its own block below and its own switch, and
  // a fixture that exercises routing and planning at once proves neither. The plugin's
  // own default — the gate is on — is what that block runs on.
  // The initiative level is the same story: most fixtures exercise the mesh itself, and a
  // closed mesh would prove the level rather than the routing. The strict default has its
  // own block; these run at the level the mesh had before the levels existed.
  return { relayPlanGate: false, relayObedience: 'balanced', storePath, relayStorePath: path.join(root, name + '-relay.json'), ...extra }
}

/** The installation's own ledger, which no test host may ever write. */
const realRelayFile = path.join(
  process.env.DSH_HOME !== undefined && process.env.DSH_HOME !== ''
    ? process.env.DSH_HOME
    : path.join(os.homedir(), '.dsh'),
  'maestro',
  'workspace-relay.json',
)
const realRelayBefore = fs.existsSync(realRelayFile) ? fs.readFileSync(realRelayFile, 'utf8') : null
const granted = path.join(root, 'granted-one')
const other = path.join(root, 'granted-two')
const plainFile = path.join(root, 'plain.txt')
/** Deliberately different from `header.cwd` so the reported start directory is provable. */
const currentDir = path.join(root, 'current-directory')
const parentId = 'session-11111111-2222-3333-4444-555555555555'
const forkId = 'session-66666666-7777-8888-9999-000000000000'
const subagentId = 'session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'

fs.mkdirSync(granted, { recursive: true })
fs.mkdirSync(other, { recursive: true })
fs.writeFileSync(plainFile, 'not a directory')

let failed = 0
function check(label, condition, detail) {
  if (condition) {
    console.log('OK   ' + label)
    return
  }
  failed += 1
  console.log('FAIL ' + label + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)))
}

function sessionOf(id, extra = {}) {
  const events = []
  const session = {
    id,
    header: { version: 2, id, createdAt: Date.now(), cwd: root, isSeeded: false, ...extra },
    seq: 0,
    events,
    /** Durable log read, the shape the plugin uses for progress and answers. */
    snapshotEvents(from = 0) {
      return events.filter((event) => event.seq >= from)
    },
    /** Append one durable event and advance the log position. */
    append(type, data) {
      const event = { type, seq: events.length + 1, time: Date.now(), data }
      events.push(event)
      session.seq = event.seq
      return event
    },
  }
  return session
}

/**
 * Wait until a predicate holds, so a check never races the asynchronous settle
 * of the return leg.
 *
 * @param predicate - Condition to poll.
 * @param budgetMs - How long to keep polling.
 * @returns The final predicate result.
 */
async function waitFor(predicate, budgetMs = 2_000) {
  const deadline = Date.now() + budgetMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return predicate()
}

/** The working-directory notices one test host registered in agent scopes. */
function directoryNotices(host) {
  return host.scopedContexts.filter((entry) => entry.contribution.name === 'maestro-additional-directories')
}

/** The peer-catalogue notices one test host registered in agent scopes. */
function peerNotices(host) {
  return host.scopedContexts.filter((entry) => entry.contribution.name === 'maestro-workspace-peers')
}

function makeResponse() {
  return {
    status: 0,
    body: '',
    headersSent: false,
    writeHead(status) {
      this.status = status
      this.headersSent = true
    },
    end(payload) {
      this.body = payload === undefined ? '' : String(payload)
    },
  }
}

function makeRequest(method, url, body) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
  return {
    method,
    url,
    [Symbol.asyncIterator]() {
      let index = 0
      return {
        next: async () => (index < chunks.length ? { value: chunks[index++], done: false } : { done: true }),
      }
    },
  }
}

/**
 * One fake Harness host.
 *
 * `scopedContexts` collects contributions registered through an agent's own
 * context; `globalContexts` collects any registered on the plugin's root, which
 * would leak one session's directories into every other session's request.
 */
function makeHost(storePath, mode = 'workspace-write', options = {}) {
  /** event name -> every listener, because more than one feature may subscribe. */
  const handlers = new Map()
  const effects = []
  const grants = []
  const removals = []
  const scopedContexts = []
  const globalContexts = []
  const sessions = new Map()
  const agents = new Map()
  const routes = new Map()
  const workingCalls = []
  /** Every tool definition an agent's own scope was asked to register. */
  const registered = []
  /** Messages each agent received through `followup`. */
  const delivered = new Map()
  /** Messages delivered but not yet read by a turn: the host's own inbox queue. */
  const queued = new Map()
  /** Questions the plugin asked the person, and the answerer that settles them. */
  const askedQuestions = []
  // Hosts that do not script the person's answers still have the questions API: a
  // relay that needs consent gets a click on its first option (Allow), as a person would.
  // `userQuestions: null` removes the API to exercise the unavailable path.
  const answerQuestion = options.userQuestions === undefined
    ? (request) => Promise.resolve({ answers: [{ id: request.questions[0].id, selected: [request.questions[0].options[0].label] }] })
    : typeof options.userQuestions === 'function' ? options.userQuestions : null
  const workspaces = options.workspaces ?? []
  const titles = options.titles ?? new Map()
  const changes = options.changes ?? new Map()
  let currentDirectory = currentDir

  sessions.set(parentId, sessionOf(parentId))
  sessions.set(forkId, sessionOf(forkId, { parentSession: parentId }))
  sessions.set(subagentId, sessionOf(subagentId, { parentSession: parentId, origin: 'subagent' }))

  /** Attach one agent to a Session: the harness's stand-in for the host's wiring. */
  function attachAgent(id, mode = 'scoped') {
    const disposers = []
    const agent = { id, status: 'idle', session: sessions.get(id) }
    agent.followup = (message) => {
      const list = delivered.get(id) ?? []
      list.push(message)
      delivered.set(id, list)
      const session = sessions.get(id)
      if (session !== undefined) session.append('agent/inbox/spliced', { 'next-turn': [message] })
      const waiting = queued.get(id) ?? []
      waiting.push(message)
      queued.set(id, waiting)
    }
    if (mode !== 'none') {
      agent.ctx = {
        effect(callback) {
          const dispose = callback()
          disposers.push(dispose)
          return dispose
        },
      }
      if (mode === 'scoped') {
        agent.ctx.systemPrompt = {
          context(contribution) {
            scopedContexts.push({ id, contribution })
            return () => {}
          },
        }
        agent.ctx.tools = {
          register(definition) {
            registered.push({ agentId: id, definition })
            return () => {}
          },
        }
      }
    }
    agents.set(id, agent)
    return { agent, disposers }
  }

  const controller = {
    /**
     * The real controller resolves OR RESUMES a Session, so this stub attaches an
     * agent to any Session the harness knows — emitting `agent/created`, the way the
     * host wires a resumed Session — and reports an unknown one as missing.
     */
    async resolveAgent(id) {
      const existing = agents.get(id)
      if (existing !== undefined) return { agent: existing }
      if (!sessions.has(id)) {
        return { error: { code: 'session/not-found', message: 'no session ' + id } }
      }
      const { agent } = attachAgent(id)
      await emit('agent/created', { agent, source: 'resume' })
      return { agent }
    },
  }

  const ctx = {
    logger: { warn: (text) => console.log('     [plugin warn] ' + text) },
    on(event, handler) {
      const listeners = handlers.get(event) ?? []
      listeners.push(handler)
      handlers.set(event, listeners)
    },
    effect(callback) {
      const dispose = callback()
      effects.push(dispose)
      return dispose
    },
    get(name) {
      if (name === 'sessionController') return options.sessionController === false ? undefined : controller
      if (name === 'workspaceRegistry') {
        return {
          list: () => workspaces,
          get: (id) => workspaces.find((workspace) => workspace.id === id),
        }
      }
      if (name === 'sessionTitle') {
        return {
          get(session) {
            const title = titles.get(session.id)
            return title === undefined ? undefined : { title }
          },
        }
      }
      if (name === 'workspaceChanges') return { summary: (id, seq) => changes.get(id + ':' + seq) }
      if (name === 'userQuestions') {
        if (answerQuestion === null) return undefined
        return {
          ask(request) {
            askedQuestions.push(request)
            return answerQuestion(request)
          },
        }
      }
      return undefined
    },
    sessions: { get: (id) => sessions.get(id), list: () => [...sessions.values()] },
    agents: { get: (id) => agents.get(id), list: () => [...agents.values()] },
    workingDirectory: {
      get: () => currentDirectory,
      set: (agent, directory) => {
        workingCalls.push({ agent: agent.id, path: directory })
        currentDirectory = directory
        return Promise.resolve(directory)
      },
    },
    sandboxPolicy: {
      defaultMode: mode,
      overrideOf: () => mode,
      registerWritableRoot(_session, directory) {
        grants.push(directory)
        return () => removals.push(directory)
      },
    },
    systemPrompt: {
      context(contribution) {
        globalContexts.push(contribution)
        return () => {}
      },
    },
    webServer: {
      register(registered) {
        routes.set(registered.path, registered.handler)
        return () => routes.delete(registered.path)
      },
    },
  }

  /**
   * Commit the one message a turn now reads, the way the host drains its inbox.
   *
   * The queue yields each delivered message as a `user/message` carrying the SAME id
   * the splice carried, one per turn: a request delivered while the target is busy
   * waits here instead, and is read by a later turn than the one that was running.
   * That id is what ties an answer to the request it belongs to.
   *
   * @param id - Session whose turn just opened.
   * @param session - That session's log.
   */
  async function drain(id, session) {
    const waiting = queued.get(id) ?? []
    const [message] = waiting
    if (message === undefined) return
    queued.set(id, waiting.slice(1))
    const event = session.append('user/message', { id: message.id, role: 'user', content: message.content })
    await emit('session/event', session, event)
  }

  async function call(method, url, body) {
    const pathname = url.split('?')[0]
    const handler = routes.get(pathname)
    if (handler === undefined) throw new Error(`no route registered for ${pathname}`)
    const response = makeResponse()
    await handler(makeRequest(method, url, body), response)
    return { status: response.status, body: response.body === '' ? null : JSON.parse(response.body) }
  }

  /** Fire every listener of one event, the way the real event bus does. */
  async function emit(event, ...payload) {
    for (const listener of handlers.get(event) ?? []) await listener(...payload)
  }

  return {
    ctx,
    handlers,
    effects,
    grants,
    removals,
    workingCalls,
    scopedContexts,
    globalContexts,
    sessions,
    agents,
    registered,
    delivered,
    askedQuestions,
    titles,
    changes,
    emit,
    get routeRegistered() {
      return routes.has('/maestro/session-directories')
        && routes.has('/maestro/session-directories/list')
        && routes.has('/maestro/session-directories/working-directory')
    },
    call,
    /** Every tool definition the given agent's scope was asked to register. */
    toolsOf(id) {
      return registered.filter((entry) => entry.agentId === id).map((entry) => entry.definition)
    },
    /** Every message the given agent received through `followup`. */
    inboxOf(id) {
      return delivered.get(id) ?? []
    },
    /** Wire the plugin's events for a session exactly as the real log would. */
    async advance(id, type, data) {
      const session = sessions.get(id)
      if (session === undefined) throw new Error(`no session ${id}`)
      const event = session.append(type, data)
      await emit('session/event', session, event)
      if (type === 'turn/start') await drain(id, session)
      return event
    },
    /** mode: 'scoped' (agent context with systemPrompt), 'no-prompt', or 'none'. */
    addAgent: attachAgent,
  }
}

const plugin = await import(pathToFileURL(path.join(bundle, 'index.js')).href)

// ---------------------------------------------------------------- happy path
const host = makeHost(storeFile)
plugin.apply(host.ctx, configFor('host', storeFile))
check('the route is registered on the web server', host.routeRegistered)
check('the plugin registered its own effects', host.effects.length >= 2, host.effects.length)

// The panel's own browser: directories only, starting wherever it is asked.
const listing = await host.call('GET', '/maestro/session-directories/list?path=' + encodeURIComponent(root))
check('the browser lists one level', listing.status === 200 && listing.body?.ok === true, listing)
check('only directories are listed, sorted by name',
  JSON.stringify(listing.body?.value?.entries?.map((entry) => entry.name)) === JSON.stringify(['granted-one', 'granted-two']),
  listing.body?.value?.entries)
check('the listing reports its resolved path and its parent',
  listing.body?.value?.path === fs.realpathSync(root) && typeof listing.body?.value?.parent === 'string',
  { path: listing.body?.value?.path, parent: listing.body?.value?.parent })
check('a small directory is not truncated', listing.body?.value?.truncated === false)

const listingRelative = await host.call('GET', '/maestro/session-directories/list?path=relative%5Cdir')
check('the browser refuses a relative path',
  listingRelative.status === 400 && listingRelative.body?.error?.code === 'not-absolute', listingRelative)

const listingFile = await host.call('GET', '/maestro/session-directories/list?path=' + encodeURIComponent(plainFile))
check('the browser refuses a file',
  listingFile.status === 400 && listingFile.body?.error?.code === 'not-a-directory', listingFile)

const listingMissing = await host.call('GET', '/maestro/session-directories/list?path=' + encodeURIComponent(path.join(root, 'nope')))
check('the browser reports an unreadable directory',
  listingMissing.status === 404 && listingMissing.body?.error?.code === 'directory-unreadable', listingMissing)

const listingWrongMethod = await host.call('PUT', '/maestro/session-directories/list?path=' + encodeURIComponent(root), {})
check('the browser refuses a write method',
  listingWrongMethod.status === 405 && listingWrongMethod.body?.error?.code === 'method-not-allowed', listingWrongMethod)

const empty = await host.call('GET', '/maestro/session-directories?sessionId=' + parentId)
check('GET an empty list succeeds', empty.status === 200 && empty.body?.ok === true, empty)
check('an empty list reports the live session and its mode',
  empty.body?.value?.live === true && empty.body?.value?.mode === 'workspace-write' && empty.body?.value?.effective === true,
  empty.body?.value)
check('the panel is told where the session works, for the chooser start directory',
  empty.body?.value?.projectRoot === currentDir, empty.body?.value?.projectRoot)

const noSession = await host.call('GET', '/maestro/session-directories')
check('GET without a sessionId is refused', noSession.status === 400 && noSession.body?.error?.code === 'bad-session', noSession)

const relative = await host.call('PUT', '/maestro/session-directories', { sessionId: parentId, dirs: ['relative\\path'] })
check('a relative path is refused', relative.status === 400 && relative.body?.error?.code === 'not-absolute', relative)

const notDirectory = await host.call('PUT', '/maestro/session-directories', { sessionId: parentId, dirs: [plainFile] })
check('a file is refused', notDirectory.status === 400 && notDirectory.body?.error?.code === 'not-a-directory', notDirectory)

const missing = await host.call('PUT', '/maestro/session-directories', { sessionId: parentId, dirs: [path.join(root, 'nope')] })
check('a missing directory is refused', missing.status === 400 && missing.body?.error?.code === 'unusable-path', missing)

const tooMany = await host.call('PUT', '/maestro/session-directories', {
  sessionId: parentId,
  dirs: Array.from({ length: 17 }, (_, index) => path.join(root, 'many-' + index)),
})
check('more than maxDirectories is refused', tooMany.status === 400 && tooMany.body?.error?.code === 'too-many', tooMany)

const stored = await host.call('PUT', '/maestro/session-directories', { sessionId: parentId, dirs: [granted, other, granted] })
check('a valid list is stored', stored.status === 200 && stored.body?.value?.dirs?.length === 2, stored)
check('duplicates collapse', new Set(stored.body.value.dirs.map((entry) => entry.path)).size === 2, stored.body.value.dirs)

const written = JSON.parse(fs.readFileSync(storeFile, 'utf8'))
check('the store file carries version 1', written.version === 1, written)
check('the store file holds both canonical directories',
  written.sessions[parentId].dirs.length === 2 && written.sessions[parentId].dirs.every((dir) => fs.realpathSync(dir) === dir),
  written.sessions[parentId])
check('the store file stamps updatedAt', typeof written.sessions[parentId].updatedAt === 'string', written.sessions[parentId])

const reread = await host.call('GET', '/maestro/session-directories?sessionId=' + parentId)
check('GET returns the stored list with existence flags',
  reread.body.value.dirs.length === 2 && reread.body.value.dirs.every((entry) => entry.exists === true),
  reread.body.value)

// ------------------------------------------------------- per-agent behaviour
const parent = host.addAgent(parentId)
await host.emit('agent/created', { agent: parent.agent, source: 'startup' })
check('both directories are granted to the live agent', host.grants.length === 2, host.grants)
check('the model notice is registered in the agent scope, never globally',
  directoryNotices(host).length === 1 && host.globalContexts.length === 0,
  { scoped: directoryNotices(host).length, global: host.globalContexts.length })
const parentNotice = directoryNotices(host)[0].contribution
check('the notice names the plugin context contribution',
  parentNotice.name === 'maestro-additional-directories' && typeof parentNotice.order === 'number',
  { name: parentNotice.name, order: parentNotice.order })
const text = parentNotice.text()
check('the model is told about the working directory and both additional directories',
  typeof text === 'string' && text.includes(currentDir) && text.includes(granted) && text.includes(other), text)
check('the notice states the resolution rule for relative paths',
  text.includes('relative paths resolve here')
    && text.includes('a relative path always resolves against the working directory'), text)
check('the notice requires asking when one name exists in several directories',
  text.includes('ask which they meant'), text)
check('under workspace-write the notice states the writability it grants',
  text.includes('freely'), text)

// --------------------------------------------- making one directory the workdir
const moved = await host.call('POST', '/maestro/session-directories/working-directory', { sessionId: parentId, path: other })
check('a listed directory can become the session working directory',
  moved.status === 200 && moved.body?.value?.workingDirectory === fs.realpathSync(other), moved)
check('the working-directory service got that agent and the canonical path',
  host.workingCalls.length === 1 && host.workingCalls[0].agent === parentId && host.workingCalls[0].path === fs.realpathSync(other),
  host.workingCalls)
const afterMove = await host.call('GET', '/maestro/session-directories?sessionId=' + parentId)
check('the panel then starts its browser in the new working directory',
  afterMove.body?.value?.projectRoot === fs.realpathSync(other), afterMove.body?.value?.projectRoot)

const moveRelative = await host.call('POST', '/maestro/session-directories/working-directory', { sessionId: parentId, path: 'relative\\dir' })
check('the action refuses a relative path',
  moveRelative.status === 400 && moveRelative.body?.error?.code === 'not-absolute', moveRelative)

const moveOffline = await host.call('POST', '/maestro/session-directories/working-directory', { sessionId: subagentId, path: other })
check('the action refuses a session that is not running',
  moveOffline.status === 409 && moveOffline.body?.error?.code === 'session-not-running', moveOffline)

const moveRead = await host.call('GET', '/maestro/session-directories/working-directory?sessionId=' + parentId)
check('the action refuses a read method',
  moveRead.status === 405 && moveRead.body?.error?.code === 'method-not-allowed', moveRead)

host.emit('agent/disposed', { agent: parent.agent })
check('agent disposal removes every grant', host.removals.length === 2, host.removals)

await host.emit('agent/created', { agent: parent.agent, source: 'resume' })
check('resume installs the grants again', host.grants.length === 4, host.grants)

// An agent without its own context must still be served, without a global notice.
const fallback = host.addAgent(parentId, 'none')
host.agents.set(parentId, fallback.agent)
await host.emit('agent/created', { agent: fallback.agent, source: 'resume' })
check('an agent without agent.ctx still gets its grants', host.grants.length === 6, host.grants)

// An agent whose scoped context exposes no systemPrompt degrades loudly.
const noPrompt = host.addAgent(parentId, 'no-prompt')
host.agents.set(parentId, noPrompt.agent)
await host.emit('agent/created', { agent: noPrompt.agent, source: 'resume' })
check('an agent without a scoped systemPrompt still gets its grants', host.grants.length === 8, host.grants)
check('no notice is registered globally instead',
  host.globalContexts.length === 0 && directoryNotices(host).length === 2,
  { scoped: directoryNotices(host).length, global: host.globalContexts.length })
host.agents.set(parentId, parent.agent)

// ------------------------------------------------------------ inheritance
const fork = host.addAgent(forkId)
await host.emit('agent/created', { agent: fork.agent, source: 'startup' })
const afterFork = JSON.parse(fs.readFileSync(storeFile, 'utf8'))
check('a user fork inherits the parent list', afterFork.sessions[forkId]?.dirs?.length === 2, afterFork.sessions[forkId])
check('the fork receives its own grants', host.grants.length === 10, host.grants.slice(-2))

const subagent = host.addAgent(subagentId)
const grantsBeforeSubagent = host.grants.length
await host.emit('agent/created', { agent: subagent.agent, source: 'startup' })
check('a subagent inherits nothing', host.grants.length === grantsBeforeSubagent, host.grants.slice(grantsBeforeSubagent))
check('a subagent writes no entry', JSON.parse(fs.readFileSync(storeFile, 'utf8')).sessions[subagentId] === undefined)

// --------------------------------------------------------- notice disappears
const cleared = await host.call('PUT', '/maestro/session-directories', { sessionId: parentId, dirs: [] })
check('an empty list is accepted', cleared.status === 200 && cleared.body.value.dirs.length === 0, cleared)
check('the model notice goes empty with the list', parentNotice.text() === '', parentNotice.text())
check('the entry leaves the store file', JSON.parse(fs.readFileSync(storeFile, 'utf8')).sessions[parentId] === undefined)

// ------------------------------------------------------------- robust store
fs.writeFileSync(brokenStore, '{ this is not json')
const brokenHost = makeHost(brokenStore)
plugin.apply(brokenHost.ctx, configFor('broken', brokenStore))
const before = fs.readFileSync(brokenStore, 'utf8')
const refused = await brokenHost.call('PUT', '/maestro/session-directories', { sessionId: parentId, dirs: [granted] })
check('a broken store refuses writes loudly', refused.status === 503 && refused.body?.error?.code === 'store-unavailable', refused)
check('a broken store is never overwritten', fs.readFileSync(brokenStore, 'utf8') === before)
const listed = await brokenHost.call('GET', '/maestro/session-directories?sessionId=' + parentId)
check('a broken store still reports its problem to the panel',
  typeof listed.body?.value?.storeProblem === 'string' && listed.body.value.storeProblem !== '', listed.body?.value)

// ------------------------------------------------- mode-aware model notice
// The notice must never promise a writability the current mode does not grant.
const readOnlyStore = path.join(root, 'read-only.json')
fs.writeFileSync(readOnlyStore, JSON.stringify({
  version: 1,
  sessions: { [parentId]: { dirs: [granted], updatedAt: new Date().toISOString() } },
}))
const readOnlyHost = makeHost(readOnlyStore, 'read-only')
readOnlyHost.addAgent(parentId)
plugin.apply(readOnlyHost.ctx, configFor('read-only', readOnlyStore))
for (let attempt = 0; attempt < 100 && directoryNotices(readOnlyHost).length === 0; attempt += 1) {
  await new Promise((resolve) => setTimeout(resolve, 20))
}
const readOnlyText = directoryNotices(readOnlyHost)[0]?.contribution?.text() ?? ''
check('under read-only the notice claims no writability',
  readOnlyText.includes('Read only') && !readOnlyText.includes('freely'), readOnlyText)
const readOnlyGet = await readOnlyHost.call('GET', '/maestro/session-directories?sessionId=' + parentId)
check('the route reports the read-only mode to the panel',
  readOnlyGet.body?.value?.mode === 'read-only' && readOnlyGet.body?.value?.effective === false, readOnlyGet.body?.value)

// ------------------------------------------ adopting already-live sessions
// Installation into a running profile, or a plugin reload, never fires
// `agent/created` again; the plugin must adopt what is live right now.
const adoptStore = path.join(root, 'adopt.json')
fs.writeFileSync(adoptStore, JSON.stringify({
  version: 1,
  sessions: { [parentId]: { dirs: [granted], updatedAt: new Date().toISOString() } },
}))
const adoptHost = makeHost(adoptStore)
adoptHost.addAgent(parentId)
plugin.apply(adoptHost.ctx, configFor('adopt', adoptStore))
for (let attempt = 0; attempt < 100 && adoptHost.grants.length === 0; attempt += 1) {
  await new Promise((resolve) => setTimeout(resolve, 20))
}
check('an install adopts a session that is already live',
  adoptHost.grants.length === 1 && adoptHost.grants[0] === fs.realpathSync(granted), adoptHost.grants)
check('the adopted session gets its notice in the agent scope',
  adoptHost.globalContexts.length === 0 && directoryNotices(adoptHost).length === 1,
  { scoped: directoryNotices(adoptHost).length, global: adoptHost.globalContexts.length })
check('the adopted session is reachable by the route',
  (await adoptHost.call('GET', '/maestro/session-directories?sessionId=' + parentId)).body.value.dirs.length === 1)

// -------------------------------------------------------- relay probe spine
// The relay's own contract: the message one sibling sends another carries the
// Harness's `agent-message`/`relay` attribution, and the probe route reports
// what it can and cannot do instead of failing silently.
const relayModule = await import(pathToFileURL(path.join(bundle, 'lib', 'relay.js')).href)
const relaySender = 'session-99999999-8888-7777-6666-555555555555'
const built = await relayModule.buildRelayMessage(relaySender, 'align the MT5 bot with the latest changes')
check('the relay message is a user message', built.message.role === 'user', built.message.role)
check('the relay message is identified and frozen',
  typeof built.message.id === 'string' && built.message.id.length > 0 && Object.isFrozen(built.message))
check('the relay message carries the agent-message relay attribution',
  built.message.source.kind === 'agent-message' && built.message.source.form === 'relay'
  && built.message.source.senderSessionId === relaySender, built.message.source)
check('the relay text reaches the model',
  Array.isArray(built.message.content) && built.message.content[0]?.type === 'text'
  && String(built.message.content[0].text).includes('align the MT5 bot'))
check('outside the Loader the literal fallback reports itself',
  built.factoryMode === 'literal-fallback', built.factoryMode)
check('the factory mode is readable for a probe',
  relayModule.messageFactoryMode() === built.factoryMode, relayModule.messageFactoryMode())

// ------------------------------------------------------ peers, tools, answer
// One workspace with five open siblings, one closed session and one subagent.
const peerIds = [0, 1, 2, 3, 4].map((n) => `session-a1b2c3d${n}-0000-0000-0000-000000000000`)
const peerWorkspace = {
  id: 'workspace-00000000-0000-0000-0000-0000000000ff',
  title: 'SC AI AutoTrader',
  path: root,
  sessionIds: [...peerIds, subagentId, forkId],
}
const peerTitles = new Map([
  [peerIds[1], 'cTrader'],
  [peerIds[2], 'Web server'],
  [peerIds[3], 'Bot'],
  [peerIds[4], 'Bot'],
])
const peerStore = path.join(root, 'relay-peers.json')
const peerHost = makeHost(peerStore, 'workspace-write', { workspaces: [peerWorkspace], titles: peerTitles })
plugin.apply(peerHost.ctx, configFor('peer', peerStore, { relayHubOnly: false }))
for (const id of peerIds) {
  peerHost.sessions.set(id, sessionOf(id))
  peerHost.addAgent(id)
  await peerHost.emit('agent/created', { agent: peerHost.agents.get(id), source: 'startup' })
}

const tools = peerHost.toolsOf(peerIds[0])
check('the seven relay tools are registered in the agent scope',
  tools.map((tool) => tool.name).sort().join(',') === 'ask_session,ask_sessions,peer_changes,relay_decision,relay_plan,tell_session,workspace_peers',
  tools.map((tool) => tool.name))
// The driver of the Harness overlaps sibling calls only when the definition says
// so; a tool that omits this is dispatched exclusively, one relay per step.
check('every relay tool declares itself safe to run beside a sibling call',
  tools.every((tool) => typeof tool.isConcurrencySafe === 'function' && tool.isConcurrencySafe({ peer: 'cTrader' }) === true),
  tools.map((tool) => [tool.name, typeof tool.isConcurrencySafe]))
const peersTool = tools.find((tool) => tool.name === 'workspace_peers')
const tellTool = tools.find((tool) => tool.name === 'tell_session')
const askTool = tools.find((tool) => tool.name === 'ask_session')
const changesTool = tools.find((tool) => tool.name === 'peer_changes')
const asA = { agent: { id: peerIds[0] } }
const asB = { agent: { id: peerIds[1] } }

const peerListing = await peersTool.execute({}, asA)
check('workspace_peers names the siblings and leaves the caller out',
  peerListing.ok === true && peerListing.peers.length === 6
  && peerListing.peers.every((peer) => peer.sessionId !== peerIds[0])
  && peerListing.peers.find((peer) => peer.sessionId === peerIds[1])?.name === 'cTrader',
  peerListing.peers)
check('a sibling with no live agent is listed as not live',
  peerListing.peers.find((peer) => peer.sessionId === forkId)?.live === false, peerListing.peers)
check('the workspace is reported with its title and the rule that answered',
  peerListing.workspace?.title === 'SC AI AutoTrader' && peerListing.workspace?.via === 'registry', peerListing.workspace)
// `sessionIds` is display order and a session is prepended when it attaches, so
// the first session created is the last entry — the hub nobody had to configure.
check('with nothing configured, the hub is the first session created',
  peerListing.peers.filter((peer) => peer.hub === true).length === 1
  && peerListing.peers.find((peer) => peer.hub === true)?.sessionId === forkId,
  peerListing.peers.filter((peer) => peer.hub === true))

const told = await tellTool.execute({ peer: 'cTrader', task: 'align the MT5 bot with the latest changes' }, asA)
check('tell_session delivers to the peer named by its title',
  told.ok === true && told.relayId === 1 && told.target === peerIds[1] && told.hop === 1
  && told.woken === false, told)
const relayed = peerHost.inboxOf(peerIds[1])
check('the target received exactly one relayed message', relayed.length === 1, relayed.length)
check('the relayed message carries the envelope, the task and the closing rule',
  String(relayed[0]?.content?.[0]?.text).includes('relay #1')
  && String(relayed[0]?.content?.[0]?.text).includes('align the MT5 bot')
  && String(relayed[0]?.content?.[0]?.text).includes('delivered back to it automatically'),
  String(relayed[0]?.content?.[0]?.text).slice(0, 240))
check('the relayed message is attributed to the sender, not to the person',
  relayed[0]?.source?.kind === 'agent-message' && relayed[0]?.source?.form === 'relay'
  && relayed[0]?.source?.senderSessionId === peerIds[0], relayed[0]?.source)

const ambiguous = await tellTool.execute({ peer: 'Bot', task: 'x' }, asA)
check('an ambiguous name is refused with its candidates',
  ambiguous.ok === false && ambiguous.error === 'peer-ambiguous' && ambiguous.candidates?.length === 2, ambiguous)
const unknown = await tellTool.execute({ peer: 'nonexistent', task: 'x' }, asA)
check('an unknown name is refused with the available peers',
  unknown.ok === false && unknown.error === 'peer-unknown' && unknown.available?.length === 6, unknown)
// The point of delegating: a sibling that is not open yet is started, not refused.
const closedTell = await tellTool.execute({ peer: forkId, task: 'align the parameters' }, asA)
check('a sibling that is not open is started and receives the relay',
  closedTell.ok === true && closedTell.target === forkId && closedTell.woken === true, closedTell)
check('the started sibling was wired as a live session',
  peerHost.agents.get(forkId) !== undefined && peerHost.inboxOf(forkId).length === 1,
  { agents: [...peerHost.agents.keys()].length, inbox: peerHost.inboxOf(forkId).length })
const wakeLedger = await peerHost.call('GET', relayModule.LEDGER_ROUTE + '?sessionId=' + peerIds[0])
check('the relay to a started sibling is recorded in the ledger',
  wakeLedger.body?.value?.relays?.some((entry) => entry.to === forkId) === true,
  wakeLedger.body?.value?.relays?.map((entry) => [entry.to, entry.state]))
const subTell = await tellTool.execute({ peer: subagentId, task: 'x' }, asA)
check('a subagent session is refused as unaddressable',
  subTell.ok === false && subTell.error === 'peer-subagent', subTell)
const selfTell = await tellTool.execute({ peer: 'cTrader', task: 'x' }, asB)
check('a session cannot relay to itself by its own name',
  selfTell.ok === false && selfTell.error === 'relay-self', selfTell)
const back = await tellTool.execute({ peer: peerIds[0], task: 'reply' }, asB)
check('a chain may not revisit the session it came from',
  back.ok === false && back.error === 'relay-cycle', back)

const ownChange = await peerHost.advance(peerIds[0], 'workspace/changes', {})
peerHost.changes.set(peerIds[0] + ':' + ownChange.seq, {
  turn: 4,
  cwd: root,
  total: 2,
  added: 12,
  deleted: 3,
  files: [{ display: 'Bot.cs' }, { display: 'Config.json' }],
})
const withEvidence = await tellTool.execute({ peer: 'Web server', task: 'add an API', attach_changes: true }, asA)
check('attach_changes is reported on the receipt',
  withEvidence.ok === true && withEvidence.evidenceAttached === true, withEvidence)
check('the attached evidence reaches the target',
  String(peerHost.inboxOf(peerIds[2])[0]?.content?.[0]?.text).includes('Changed files in the last recorded turn')
  && String(peerHost.inboxOf(peerIds[2])[0]?.content?.[0]?.text).includes('Bot.cs'),
  String(peerHost.inboxOf(peerIds[2])[0]?.content?.[0]?.text).slice(0, 300))

await peerHost.advance(peerIds[1], 'turn/start', { turn: 7 })
await peerHost.advance(peerIds[1], 'assistant/message', {
  turn: 7,
  step: 1,
  message: { role: 'assistant', content: [{ type: 'text', text: 'I aligned MT5 with the latest changes.' }] },
})
await peerHost.advance(peerIds[1], 'turn/end', { turn: 7, reason: { kind: 'completed' } })
await waitFor(() => peerHost.inboxOf(peerIds[0]).length >= 1)
const answers = peerHost.inboxOf(peerIds[0])
check('the answer comes back to the sender as a relay',
  answers.length === 1 && answers[0]?.source?.kind === 'agent-message'
  && answers[0]?.source?.senderSessionId === peerIds[1], answers.map((message) => message.source))
check('the answer carries the closing text of that turn and names the relay',
  String(answers[0]?.content?.[0]?.text).includes('I aligned MT5')
  && String(answers[0]?.content?.[0]?.text).includes('relay #1'),
  String(answers[0]?.content?.[0]?.text).slice(0, 200))

const asking = askTool.execute({ peer: 'Web server', task: 'a new API is needed: give me the payload', timeout_seconds: 20 }, asA)
// The delivery commits asynchronously; let it land before driving the target's
// turn, so the request is really inside the turn that answers it.
await new Promise((resolve) => setTimeout(resolve, 20))
// "Web server" already had one relay waiting (the evidence `tell` above), and a turn
// reads one queued request: the ask is read by the turn after the one that reads it.
await peerHost.advance(peerIds[2], 'turn/start', { turn: 3 })
await peerHost.advance(peerIds[2], 'assistant/message', {
  turn: 3,
  step: 1,
  message: { role: 'assistant', content: [{ type: 'text', text: 'Change list received.' }] },
})
await peerHost.advance(peerIds[2], 'turn/end', { turn: 3, reason: { kind: 'completed' } })
await peerHost.advance(peerIds[2], 'turn/start', { turn: 4 })
await peerHost.advance(peerIds[2], 'assistant/message', {
  turn: 4,
  step: 1,
  message: { role: 'assistant', content: [{ type: 'text', text: 'Here is the payload: POST /api/orders' }] },
})
await peerHost.advance(peerIds[2], 'turn/end', { turn: 4, reason: { kind: 'completed' } })
const answered = await asking
check('ask_session returns the answer of the turn it waited for',
  answered.ok === true && answered.status === 'answered'
  && String(answered.answer).includes('POST /api/orders'), answered)
await waitFor(() => peerHost.inboxOf(peerIds[0]).length >= 3)
check('every answer reached the sender', peerHost.inboxOf(peerIds[0]).length === 3, peerHost.inboxOf(peerIds[0]).length)

const timeoutStart = Date.now()
const timedOut = await askTool.execute({ peer: peerIds[3], task: 'question with no answer', timeout_seconds: 5 }, asA)
check('ask_session degrades to pending when the timeout expires',
  timedOut.ok === true && timedOut.status === 'pending' && Date.now() - timeoutStart >= 4_500,
  { ...timedOut, elapsed: Date.now() - timeoutStart })

// ---------------------------------------------------------------- fan-out
// A workspace of its own keeps the in-flight counters of the checks above intact.
const fanIds = [0, 1, 2, 3].map((n) => `session-fa000000${n}-0000-0000-0000-000000000000`)
const fanWorkspace = { id: 'workspace-fan', title: 'Fan-out', path: root, sessionIds: fanIds }
const fanStore = path.join(root, 'fan-store')
const fanHost = makeHost(fanStore, 'workspace-write', { workspaces: [fanWorkspace] })
plugin.apply(fanHost.ctx, configFor('fan', fanStore, { relayHubOnly: false }))
for (const id of fanIds) {
  fanHost.sessions.set(id, sessionOf(id))
  fanHost.addAgent(id)
  await fanHost.emit('agent/created', { agent: fanHost.agents.get(id), source: 'startup' })
}
const fanTools = fanHost.toolsOf(fanIds[0])
const askManyTool = fanTools.find((tool) => tool.name === 'ask_sessions')
const asFan = { agent: { id: fanIds[0] } }
const targets = fanIds.slice(1)
const batch = askManyTool.execute({
  requests: targets.map((id, index) => ({ peer: id, task: `check app ${index}` })),
  timeout_seconds: 20,
}, asFan)
// Nothing has answered, and no turn has been driven: every target must already
// hold its request. A batch that waited for the first answer before delivering the
// second would leave the other inboxes empty here, and this wait would time out.
await waitFor(() => targets.every((id) => fanHost.inboxOf(id).length === 1))
check('ask_sessions delivers to every session before it waits for any answer',
  targets.every((id) => fanHost.inboxOf(id).length === 1),
  targets.map((id) => fanHost.inboxOf(id).length))
check('each request carries its own task',
  targets.every((id, index) => String(fanHost.inboxOf(id)[0]?.content?.[0]?.text).includes(`check app ${index}`)),
  targets.map((id) => String(fanHost.inboxOf(id)[0]?.content?.[0]?.text).slice(0, 120)))
for (const [index, id] of targets.entries()) {
  const turn = 40 + index
  await fanHost.advance(id, 'turn/start', { turn })
  await fanHost.advance(id, 'assistant/message', {
    turn,
    step: 1,
    message: { role: 'assistant', content: [{ type: 'text', text: `outcome ${index}` }] },
  })
  await fanHost.advance(id, 'turn/end', { turn, reason: { kind: 'completed' } })
}
const fanResult = await batch
check('ask_sessions returns one answered entry per session, in the order it asked',
  fanResult.ok === true && fanResult.answered === 3 && fanResult.pending === 0 && fanResult.refused === 0
  && fanResult.results.every((entry, index) => entry.status === 'answered'
    && String(entry.answer).includes(`outcome ${index}`)
    && entry.peer === targets[index] && entry.relayId > 0),
  fanResult.results)
let fanLedger = await fanHost.call('GET', relayModule.LEDGER_ROUTE + '?sessionId=' + fanIds[0])
if ((fanLedger.body?.value?.relays?.length ?? 0) !== 3) {
  await new Promise((resolve) => setTimeout(resolve, 100))
  fanLedger = await fanHost.call('GET', relayModule.LEDGER_ROUTE + '?sessionId=' + fanIds[0])
}
check('a fan-out is recorded once per target',
  fanLedger.body?.value?.relays?.length === 3
  && new Set(fanLedger.body.value.relays.map((entry) => entry.to)).size === 3
  && fanLedger.body.value.relays.every((entry) => entry.state === 'answered'),
  fanLedger.body?.value?.relays?.map((entry) => [entry.to, entry.state]))

// A name the hub got wrong must not take the rest of the fan-out down with it.
const mixed = askManyTool.execute({
  requests: [{ peer: 'no-session', task: 'x' }, { peer: targets[0], task: 'second round' }],
  timeout_seconds: 20,
}, asFan)
await waitFor(() => fanHost.inboxOf(targets[0]).length === 2)
await fanHost.advance(targets[0], 'turn/start', { turn: 50 })
await fanHost.advance(targets[0], 'assistant/message', {
  turn: 50,
  step: 1,
  message: { role: 'assistant', content: [{ type: 'text', text: 'second outcome' }] },
})
await fanHost.advance(targets[0], 'turn/end', { turn: 50, reason: { kind: 'completed' } })
const mixedResult = await mixed
check('a refused target is reported on its own entry, and the rest of the batch still runs',
  mixedResult.ok === true && mixedResult.refused === 1 && mixedResult.answered === 1
  && mixedResult.results[0]?.status === 'refused' && mixedResult.results[0]?.error === 'peer-unknown'
  && mixedResult.results[0]?.hint !== undefined && mixedResult.results[0]?.available?.length === 3
  && String(mixedResult.results[1]?.answer).includes('second outcome'),
  mixedResult.results)

const fanTooWide = await askManyTool.execute({
  requests: Array.from({ length: 9 }, () => ({ peer: targets[0], task: 'x' })),
}, asFan)
check('a fan-out wider than the batch bound is refused before anything is delivered',
  fanTooWide.ok === false && fanTooWide.error === 'too-many-requests' && fanHost.inboxOf(targets[0]).length === 2, fanTooWide)
const emptyBatch = await askManyTool.execute({ requests: [] }, asFan)
check('an empty fan-out is refused instead of reporting nothing',
  emptyBatch.ok === false && emptyBatch.error === 'no-requests', emptyBatch)
const badEntry = await askManyTool.execute({ requests: [{ peer: targets[0] }] }, asFan)
check('a fan-out entry with no task is named by its index',
  badEntry.ok === false && badEntry.error === 'bad-request' && String(badEntry.hint).includes('requests[0]'), badEntry)

// The in-flight guard is a reservation, not a check-then-act: two deliveries
// dispatched in the same step cannot both take the one slot this workspace has.
const guardIds = [0, 1, 2].map((n) => `session-9a8d000${n}-0000-0000-0000-000000000000`)
const guardWorkspace = { id: 'workspace-guard', title: 'Guard', path: root, sessionIds: guardIds }
const guardStore = path.join(root, 'guard-store')
const guardHost = makeHost(guardStore, 'workspace-write', { workspaces: [guardWorkspace] })
plugin.apply(guardHost.ctx, { ...configFor('guard', guardStore), relayMaxInFlight: 1, relayHubOnly: false })
for (const id of guardIds) {
  guardHost.sessions.set(id, sessionOf(id))
  guardHost.addAgent(id)
  await guardHost.emit('agent/created', { agent: guardHost.agents.get(id), source: 'startup' })
}
const guardAsk = guardHost.toolsOf(guardIds[0]).find((tool) => tool.name === 'ask_session')
const guardSender = { agent: { id: guardIds[0] } }
const firstDelivery = guardAsk.execute({ peer: guardIds[1], task: 'first', timeout_seconds: 5 }, guardSender)
const secondDelivery = guardAsk.execute({ peer: guardIds[2], task: 'second', timeout_seconds: 5 }, guardSender)
await waitFor(() => guardIds.slice(1).some((id) => guardHost.inboxOf(id).length === 1))
// Answer whichever delivery took the slot, so the guard is not paid as a timeout.
for (const id of guardIds.slice(1)) {
  if (guardHost.inboxOf(id).length !== 1) continue
  await guardHost.advance(id, 'turn/start', { turn: 1 })
  await guardHost.advance(id, 'assistant/message', {
    turn: 1,
    step: 1,
    message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
  })
  await guardHost.advance(id, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
}
const guarded = await Promise.all([firstDelivery, secondDelivery])
check('two deliveries in one step cannot both take the last in-flight slot',
  guarded.filter((outcome) => outcome.ok === true).length === 1
  && guarded.filter((outcome) => outcome.error === 'relay-limit').length === 1,
  guarded.map((outcome) => outcome.error ?? outcome.status))

// A session that is already working keeps producing events while the plugin arms the
// return leg. Until the plugin has recorded WHERE in the log its own request landed,
// no event may settle that relay: an unknown position once meant "the whole log", so
// the session's first turn answered a request it had never seen.
const raceIds = [0, 1].map((n) => `session-7ace000${n}-0000-0000-0000-000000000000`)
const raceWorkspace = { id: 'workspace-race', title: 'Race', path: root, sessionIds: raceIds }
const raceStore = path.join(root, 'race-store')
const raceHost = makeHost(raceStore, 'workspace-write', { workspaces: [raceWorkspace] })
plugin.apply(raceHost.ctx, configFor('race', raceStore))
for (const id of raceIds) {
  raceHost.sessions.set(id, sessionOf(id))
  raceHost.addAgent(id)
  await raceHost.emit('agent/created', { agent: raceHost.agents.get(id), source: 'startup' })
}
// The target has already lived: its first turn is closed, with a text that has nothing
// to do with anything the hub will ask.
await raceHost.advance(raceIds[1], 'turn/start', { turn: 1 })
await raceHost.advance(raceIds[1], 'assistant/message', {
  turn: 1,
  step: 1,
  message: { role: 'assistant', content: [{ type: 'text', text: 'first turn: no mandate declared' }] },
})
await raceHost.advance(raceIds[1], 'turn/end', { turn: 1, reason: { kind: 'completed' } })
const plainFollowup = raceHost.agents.get(raceIds[1]).followup
raceHost.agents.get(raceIds[1]).followup = (message) => {
  plainFollowup(message)
  // The turn that is still running reports a step, exactly while the request lands.
  void raceHost.emit('session/event', raceHost.sessions.get(raceIds[1]), {
    type: 'assistant/message',
    seq: raceHost.sessions.get(raceIds[1]).seq,
    time: Date.now(),
    data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'first turn: no mandate declared' }] } },
  })
}
const raceAsk = raceHost.toolsOf(raceIds[0]).find((tool) => tool.name === 'ask_session')
const raceFlight = raceAsk.execute({ peer: raceIds[1], task: 'what is your mandate?', timeout_seconds: 20 }, { agent: { id: raceIds[0] } })
await waitFor(() => raceHost.inboxOf(raceIds[1]).length === 1)
await raceHost.advance(raceIds[1], 'turn/start', { turn: 2 })
await raceHost.advance(raceIds[1], 'assistant/message', {
  turn: 2,
  step: 1,
  message: { role: 'assistant', content: [{ type: 'text', text: 'the real mandate: build the Windows client' }] },
})
await raceHost.advance(raceIds[1], 'turn/end', { turn: 2, reason: { kind: 'completed' } })
const raceAnswer = await raceFlight
check('a relay is answered by the turn that claimed it, not by the session first turn',
  String(raceAnswer.answer).includes('the real mandate') && !String(raceAnswer.answer).includes('no mandate declared'),
  raceAnswer)

// The production case, taken from the log of the "SC AI AutoTrader" workspace: three
// requests were queued behind one running turn (turn 26, which the person aborted) and
// the target then read them one per turn (27, 28, 29). Anchoring the answer on the
// first turn that opened after the splice handed that one turn every queued request:
// the hub received the same report three times, and the STOP order — queued third —
// was settled with the report of the turn before it.
const queueIds = [0, 1].map((n) => `session-4e0e000${n}-0000-0000-0000-000000000000`)
const queueWorkspace = { id: 'workspace-queue', title: 'Queue', path: root, sessionIds: queueIds }
const queueStore = path.join(root, 'queue-store')
const queueHost = makeHost(queueStore, 'workspace-write', { workspaces: [queueWorkspace] })
plugin.apply(queueHost.ctx, configFor('queue', queueStore, { relayHubOnly: false }))
for (const id of queueIds) {
  queueHost.sessions.set(id, sessionOf(id))
  queueHost.addAgent(id)
  await queueHost.emit('agent/created', { agent: queueHost.agents.get(id), source: 'startup' })
}
// The target is already working when the requests arrive.
await queueHost.advance(queueIds[0], 'turn/start', { turn: 3 })
await queueHost.advance(queueIds[0], 'assistant/message', {
  turn: 3,
  step: 1,
  message: { role: 'assistant', content: [{ type: 'text', text: 'work in progress' }] },
})
const queuedAsks = ['first', 'second', 'STOP'].map((task) =>
  queueHost.toolsOf(queueIds[1]).find((tool) => tool.name === 'ask_session')
    .execute({ peer: queueIds[0], task, timeout_seconds: 20 }, { agent: { id: queueIds[1] } }))
await waitFor(() => queueHost.inboxOf(queueIds[0]).length === 3)
// The person aborts the running turn, exactly as the owner did, and the queued
// requests survive it.
await queueHost.advance(queueIds[0], 'turn/end', { turn: 3, reason: { kind: 'aborted', reason: { kind: 'user' } } })
for (const turn of [4, 5, 6]) {
  await queueHost.advance(queueIds[0], 'turn/start', { turn })
  await queueHost.advance(queueIds[0], 'assistant/message', {
    turn,
    step: 1,
    message: { role: 'assistant', content: [{ type: 'text', text: 'answer ' + turn }] },
  })
  await queueHost.advance(queueIds[0], 'turn/end', { turn, reason: { kind: 'completed' } })
}
const queueAnswers = (await Promise.all(queuedAsks)).map((outcome) => String(outcome.answer).trim())
check('three requests queued behind one running turn are answered one turn each',
  new Set(queueAnswers).size === 3
  && [4, 5, 6].every((turn) => queueAnswers.some((text) => text.includes('answer ' + turn))),
  queueAnswers.map((text) => text.slice(0, 60)))
check('a queued order is never settled with the answer of the turn before it',
  queueAnswers.filter((text) => text.includes('work in progress')).length === 0,
  queueAnswers.map((text) => text.slice(0, 60)))

// ----------------------------------------------- routing closed through the hub
// The default: work goes through the hub. A relay between two members is refused and
// recorded where the person reads it — the panel — instead of interrupting a chat.
const closedIds = [0, 1, 2].map((n) => `session-c105ed0${n}-0000-0000-0000-000000000000`)
const closedWorkspace = { id: 'workspace-closed', title: 'Closed', path: root, sessionIds: closedIds }
const closedStore = path.join(root, 'closed-store')
const closedHost = makeHost(closedStore, 'workspace-write', { workspaces: [closedWorkspace] })
plugin.apply(closedHost.ctx, configFor('closed', closedStore))
for (const id of closedIds) {
  closedHost.sessions.set(id, sessionOf(id))
  closedHost.addAgent(id)
  await closedHost.emit('agent/created', { agent: closedHost.agents.get(id), source: 'startup' })
}
// `sessionIds` is display order, so the first session created is the last entry.
const closedHub = closedIds[closedIds.length - 1]
const closedTellTool = closedHost.toolsOf(closedIds[0]).find((tool) => tool.name === 'tell_session')
const asMember = { agent: { id: closedIds[0] } }
const bypass = await closedTellTool.execute({ peer: closedIds[1], task: 'talk to me without going through the hub' }, asMember)
check('with the routing closed, a relay between two members is refused',
  bypass.ok === false && bypass.error === 'not-through-hub'
  && String(bypass.hint).includes('hub') && closedHost.inboxOf(closedIds[1]).length === 0, bypass)
let closedLedger = await closedHost.call('GET', relayModule.LEDGER_ROUTE + '?sessionId=' + closedIds[0])
if ((closedLedger.body?.value?.relays?.length ?? 0) === 0) {
  await new Promise((resolve) => setTimeout(resolve, 150))
  closedLedger = await closedHost.call('GET', relayModule.LEDGER_ROUTE + '?sessionId=' + closedIds[0])
}
const refusedEntry = closedLedger.body?.value?.relays?.[0]
check('the refused attempt is recorded for the panel, and nobody was interrupted',
  refusedEntry?.state === 'refused' && refusedEntry?.reason === 'not-through-hub'
  && refusedEntry?.from === closedIds[0] && refusedEntry?.to === closedIds[1]
  && String(refusedEntry?.task).includes('without going through the hub'), refusedEntry)
const memberToHub = await closedTellTool.execute({ peer: closedIds[2], task: 'report to the hub' }, asMember)
check('a member may address the hub',
  memberToHub.ok === true && closedHost.inboxOf(closedIds[2]).length === 1, memberToHub)
const hubToMember = await closedHost.toolsOf(closedHub).find((tool) => tool.name === 'tell_session')
  .execute({ peer: closedIds[1], task: 'instruction from the hub' }, { agent: { id: closedHub } })
check('the hub may address any session',
  hubToMember.ok === true && closedHost.inboxOf(closedIds[1]).length === 1, hubToMember)
const closedNotices = peerNotices(closedHost)
await waitFor(() => (closedNotices.filter((entry) => entry.id === closedIds[0]).pop()?.contribution?.text() ?? '').includes('may address only the hub'))
const memberNotice = closedNotices.filter((entry) => entry.id === closedIds[0]).pop()?.contribution?.text() ?? ''
const closedHubNotice = closedNotices.filter((entry) => entry.id === closedHub).pop()?.contribution?.text() ?? ''
check('a member is told that only the hub is addressable, and how a sibling is reached',
  memberNotice.includes('may address only the hub') && memberNotice.includes('ask the hub to pass the request on')
  && memberNotice.includes('Ask the hub with tell_session'), memberNotice.slice(0, 340))
check('the hub is told that the routing comes through it',
  closedHubNotice.includes('routed through this session') && closedHubNotice.includes('designated this session as the hub')
  && closedHubNotice.includes('Ask one of them with tell_session'), closedHubNotice.slice(0, 360))

// The switch is per workspace, and the panel is where it is flipped.
const openedRouting = await closedHost.call('PUT', relayModule.CONFIG_ROUTE, {
  workspaceId: closedWorkspace.id,
  settings: { maxHops: 2, hubOnly: false },
})
check('a workspace can open its own routing from the panel',
  openedRouting.status === 200 && openedRouting.body?.value?.settings?.hubOnly === false
  && openedRouting.body?.value?.settings?.maxHops === 2, openedRouting.body?.value)
const closedFile = JSON.parse(fs.readFileSync(path.join(root, 'closed-relay.json'), 'utf8'))
  .workspaces['workspace:workspace-closed']
check('the workspace switch is durable on disk',
  closedFile?.settings?.hubOnly === false && closedFile?.settings?.maxHops === 2, closedFile?.settings)
const directRelay = await closedTellTool.execute({ peer: closedIds[1], task: 'now we can talk' }, asMember)
check('with that workspace open, two members may address each other',
  directRelay.ok === true && closedHost.inboxOf(closedIds[1]).length === 2, directRelay)
const clearedRouting = await closedHost.call('PUT', relayModule.CONFIG_ROUTE, {
  workspaceId: closedWorkspace.id,
  settings: { hubOnly: null },
})
check('clearing the switch leaves the other limits of that workspace alone',
  clearedRouting.status === 200 && clearedRouting.body?.value?.settings?.hubOnly === undefined
  && clearedRouting.body?.value?.settings?.maxHops === 2, clearedRouting.body?.value)
const closedAgain = await closedHost.call('GET', relayModule.CONFIG_ROUTE + '?workspaceId=' + closedWorkspace.id)
check('the panel is told the routing that applies, and the deployment default',
  closedAgain.body?.value?.settings?.hubOnly === true && closedAgain.body?.value?.defaults?.hubOnly === true,
  closedAgain.body?.value?.settings)
const refusedAgain = await closedTellTool.execute({ peer: closedIds[1], task: 'direct again' }, asMember)
check('with the switch cleared, the deployment default closes the routing again',
  refusedAgain.ok === false && refusedAgain.error === 'not-through-hub', refusedAgain)
const notASwitch = await closedHost.call('PUT', relayModule.CONFIG_ROUTE, {
  workspaceId: closedWorkspace.id,
  settings: { hubOnly: 'no' },
})
check('the switch refuses a value that is not a boolean', notASwitch.status === 400, notASwitch.body)

const changeEvent = await peerHost.advance(peerIds[1], 'workspace/changes', {})
await peerHost.advance(peerIds[1], 'turn/end', { turn: 12, reason: { kind: 'completed' } })
peerHost.changes.set(peerIds[1] + ':' + changeEvent.seq, {
  turn: 12,
  cwd: root,
  total: 2,
  added: 40,
  deleted: 6,
  files: [{ display: 'Bot.mq5' }, { display: 'Config.json' }],
})
const inboxBeforeRead = peerHost.inboxOf(peerIds[1]).length
const changesRead = await changesTool.execute({ peer: 'cTrader', turns: 1 }, asA)
check('peer_changes reports the last completed turn',
  changesRead.ok === true && changesRead.turns?.[0]?.turn === 12, changesRead)
check('peer_changes lists the files recorded for that turn',
  JSON.stringify(changesRead.turns?.[0]?.changes?.files) === JSON.stringify(['Bot.mq5', 'Config.json']),
  changesRead.turns?.[0]?.changes)
check('peer_changes wakes nobody', peerHost.inboxOf(peerIds[1]).length === inboxBeforeRead)

// --------------------------------------------------------- chain guards
const hopIds = [0, 1, 2, 3, 4].map((n) => `session-b2c3d4e${n}-0000-0000-0000-000000000000`)
const hopWorkspace = { id: 'workspace-hop', title: 'Hops', path: root, sessionIds: hopIds }
const hopStore = path.join(root, 'relay-hops.json')
const hopHost = makeHost(hopStore, 'workspace-write', { workspaces: [hopWorkspace] })
plugin.apply(hopHost.ctx, configFor('hop', hopStore, { relayHubOnly: false }))
for (const id of hopIds) {
  hopHost.sessions.set(id, sessionOf(id))
  hopHost.addAgent(id)
  await hopHost.emit('agent/created', { agent: hopHost.agents.get(id), source: 'startup' })
}
const hopTell = hopHost.toolsOf(hopIds[0]).find((tool) => tool.name === 'tell_session')
const hop = (from, to) => hopTell.execute({ peer: to, task: 'chain' }, { agent: { id: from } })
const hopOne = await hop(hopIds[0], hopIds[1])
const hopTwo = await hop(hopIds[1], hopIds[2])
const hopThree = await hop(hopIds[2], hopIds[3])
const hopFour = await hop(hopIds[3], hopIds[4])
check('a chain of three hops is allowed',
  hopOne.ok === true && hopTwo.ok === true && hopThree.ok === true,
  [hopOne.ok, hopTwo.ok, hopThree.ok])
check('a fourth hop is refused as over the limit',
  hopFour.ok === false && hopFour.error === 'relay-limit', hopFour)
const hopFourth = await hop(hopIds[0], hopIds[2])
check('a fourth relay in flight is still allowed', hopFourth.ok === true, hopFourth)
const hopFifth = await hop(hopIds[0], hopIds[2])
check('the in-flight limit is enforced per workspace',
  hopFifth.ok === false && hopFifth.error === 'relay-limit', hopFifth)
const hopConfig = await hopHost.call('PUT', relayModule.CONFIG_ROUTE, {
  sessionId: hopIds[0],
  settings: { maxHops: 1, maxInFlight: 16 },
})
check('a workspace can raise its in-flight ceiling',
  hopConfig.status === 200 && hopConfig.body?.value?.settings?.maxInFlight === 16, hopConfig.body?.value)
const raised = await hop(hopIds[0], hopIds[1])
check('the raised ceiling admits another relay in flight', raised.ok === true, raised)
const hopLowered = await hop(hopIds[1], hopIds[2])
check('a workspace can lower its hop ceiling',
  hopLowered.ok === false && hopLowered.error === 'relay-limit', hopLowered)

// -------------------------------------------- durable record (T6) and panel routes (T7)
// The panel's own surface: the catalogue, the workspace configuration, the ledger.
const panelPeers = await peerHost.call('GET', relayModule.PEERS_ROUTE + '?sessionId=' + peerIds[0])
check('the peers route reports the workspace and its peers',
  panelPeers.status === 200 && panelPeers.body?.value?.peers?.length === 6
  && panelPeers.body.value.workspace?.title === 'SC AI AutoTrader', panelPeers.body?.value)
check('the peers route reports the effective limits',
  panelPeers.body?.value?.settings?.maxHops === 3 && panelPeers.body?.value?.settings?.maxInFlight === 4,
  panelPeers.body?.value?.settings)
check('the peers route reports the hub that applies, not only the stored one',
  panelPeers.body?.value?.hub === forkId, panelPeers.body?.value?.hub)
const defaultConfig = await peerHost.call('GET', relayModule.CONFIG_ROUTE + '?workspaceId=' + peerWorkspace.id)
check('the configuration route reports the same default hub to the panel',
  defaultConfig.body?.value?.hub === forkId, defaultConfig.body?.value)

const configured = await peerHost.call('PUT', relayModule.CONFIG_ROUTE, {
  sessionId: peerIds[0],
  hub: peerIds[1],
  settings: { maxHops: 2 },
})
check('the panel can choose the hub and set the limits',
  configured.status === 200 && configured.body?.value?.hub === peerIds[1]
  && configured.body?.value?.settings?.maxHops === 2, configured.body?.value)
const named = await peerHost.call('GET', relayModule.PEERS_ROUTE + '?sessionId=' + peerIds[0])
check('a session is named by its own title, not by the id',
  named.body?.value?.peers?.find((peer) => peer.sessionId === peerIds[3])?.name === 'Bot'
  && named.body?.value?.peers?.find((peer) => peer.sessionId === peerIds[2])?.name === 'Web server',
  named.body?.value?.peers)
check('a peer carries no retired role or label field',
  named.body?.value?.peers?.every((peer) => peer.role === undefined && peer.label === undefined),
  named.body?.value?.peers)
check('the designated hub is marked, and only it',
  named.body?.value?.peers?.filter((peer) => peer.hub === true).length === 1
  && named.body?.value?.peers?.find((peer) => peer.hub === true)?.sessionId === peerIds[1],
  named.body?.value?.peers)
const storedConfig = JSON.parse(fs.readFileSync(path.join(root, 'peer-relay.json'), 'utf8'))
  .workspaces['workspace:workspace-00000000-0000-0000-0000-0000000000ff']
check('the configuration is durable on disk, without the retired label map',
  storedConfig?.hub === peerIds[1] && storedConfig?.settings?.maxHops === 2
  && storedConfig?.labels === undefined, storedConfig)
const partialTell = await tellTool.execute({ peer: 'cTrade', task: 'x' }, asA)
check('the model can address a session by a unique part of its title', partialTell.ok === true, partialTell)

// What the model is told without calling a tool (T8).
const notices = peerNotices(peerHost)
check('the peer notice is registered in every agent scope, never globally',
  notices.length >= 5 && peerHost.globalContexts.length === 0,
  { notices: notices.length, global: peerHost.globalContexts.length })
await waitFor(() => (notices.filter((entry) => entry.id === peerIds[0]).pop()?.contribution?.text() ?? '').includes('cTrader'))
const noticeForA = notices.filter((entry) => entry.id === peerIds[0]).pop()?.contribution?.text() ?? ''
check('the notice names the workspace and its siblings',
  noticeForA.includes('SC AI AutoTrader') && noticeForA.includes('cTrader') && noticeForA.includes('Web server'),
  noticeForA.slice(0, 200))
check('the notice lists a peer by title alone, with no retired role',
  noticeForA.includes('- cTrader') && !noticeForA.includes('- cTrader ('), noticeForA.slice(0, 200))
check('the notice names all seven relay tools',
  ['workspace_peers', 'tell_session', 'ask_session', 'ask_sessions', 'peer_changes', 'relay_plan', 'relay_decision'].every((name) => noticeForA.includes(name)),
  noticeForA.slice(0, 240))
check('the notice states the two ways to fan out',
  noticeForA.includes('delivered in parallel') && noticeForA.includes('ask_sessions to collect every answer')
  && noticeForA.includes('one call per sibling'), noticeForA.slice(0, 420))
check('the notice sends the model back to workspace_peers for the live list',
  noticeForA.includes('live list'), noticeForA.slice(0, 240))
check('the notice requires asking about an unknown or ambiguous name',
  noticeForA.includes('ask the person which session they meant'), noticeForA.slice(0, 260))
const hubNotice = notices.filter((entry) => entry.id === peerIds[1]).pop()?.contribution?.text() ?? ''
check('the designated hub is told that it is the hub',
  hubNotice.includes('designated this session as the hub'), hubNotice.slice(0, 260))
check('a session outside any workspace is told nothing',
  (notices.filter((entry) => entry.id === parentId).pop()?.contribution?.text() ?? '') === '')

const unknownKey = await peerHost.call('PUT', relayModule.CONFIG_ROUTE, { sessionId: peerIds[0], nope: true })
check('an unknown configuration key is refused', unknownKey.status === 400, unknownKey.body)
const badLimit = await peerHost.call('PUT', relayModule.CONFIG_ROUTE, { sessionId: peerIds[0], settings: { maxHops: 99 } })
check('an out-of-range limit is refused', badLimit.status === 400, badLimit.body)
const retiredLabels = await peerHost.call('PUT', relayModule.CONFIG_ROUTE, {
  sessionId: peerIds[0], labels: { [peerIds[3]]: { name: 'MT5 Bot' } },
})
check('the retired label map is refused instead of stored', retiredLabels.status === 400, retiredLabels.body)
const badHub = await peerHost.call('PUT', relayModule.CONFIG_ROUTE, { sessionId: peerIds[0], hub: 'not a session' })
check('a hub that is not a session id is refused', badHub.status === 400, badHub.body)
// A hub that left the workspace must not leave the relay without one.
const staleHub = await peerHost.call('PUT', relayModule.CONFIG_ROUTE, {
  sessionId: peerIds[0], hub: 'session-ffffffff-0000-0000-0000-0000000000aa',
})
check('a hub nobody accounts any more is accepted as a choice', staleHub.status === 200, staleHub.body)
const afterStale = await peerHost.call('GET', relayModule.PEERS_ROUTE + '?workspaceId=' + peerWorkspace.id)
check('a stored hub that left the workspace falls back to the default',
  afterStale.body?.value?.hub === forkId, afterStale.body?.value?.hub)
const wrongMethod = await peerHost.call('DELETE', relayModule.CONFIG_ROUTE)
check('the configuration route refuses an unsupported method', wrongMethod.status === 405, wrongMethod.body)

const ledger = await peerHost.call('GET', relayModule.LEDGER_ROUTE + '?sessionId=' + peerIds[0])
check('the ledger records every relay with its outcome',
  ledger.status === 200 && ledger.body?.value?.relays?.length >= 4, ledger.body?.value?.relays)
check('an answered relay keeps the closing text and the turn',
  ledger.body?.value?.relays?.some((entry) => entry.state === 'answered'
    && String(entry.text).includes('I aligned MT5')),
  ledger.body?.value?.relays?.filter((entry) => entry.state === 'answered'))
check('a relay still waiting is recorded as waiting',
  ledger.body?.value?.relays?.some((entry) => entry.state === 'waiting'),
  ledger.body?.value?.relays?.map((entry) => entry.state))

// Input validation on the panel routes, and the one delivery failure a route
// cannot show: a composition without the resume owner.
const badSession = await peerHost.call('GET', relayModule.PEERS_ROUTE + '?sessionId=not%20a%20session')
check('the panel routes validate the session id', badSession.status === 400, badSession.body)
const missingSession = await peerHost.call('GET', relayModule.PEERS_ROUTE)
check('the panel routes require a session id', missingSession.status === 400, missingSession.body)
const workspacePanel = await peerHost.call('GET', relayModule.PEERS_ROUTE + '?workspaceId=' + peerWorkspace.id)
check('the panel can open from a workspace row, where there is no session',
  workspacePanel.status === 200 && workspacePanel.body?.value?.peers?.length === 7
  && workspacePanel.body?.value?.workspace?.title === 'SC AI AutoTrader', workspacePanel.body?.value)
const unknownWorkspace = await peerHost.call('GET', relayModule.PEERS_ROUTE + '?workspaceId=session-ffffffff-0000-0000-0000-000000000000')
check('an unknown workspace is refused', unknownWorkspace.status === 404, unknownWorkspace.body)
const workspaceConfig = await peerHost.call('PUT', relayModule.CONFIG_ROUTE, {
  workspaceId: peerWorkspace.id,
  hub: peerIds[4],
})
check('the panel also writes by workspace id',
  workspaceConfig.status === 200
  && workspaceConfig.body?.value?.hub === peerIds[4], workspaceConfig.body?.value)
const ledgerMethod = await peerHost.call('POST', relayModule.LEDGER_ROUTE, { sessionId: peerIds[0] })
check('the ledger route refuses an unsupported method', ledgerMethod.status === 405, ledgerMethod.body)

const noControllerStore = path.join(root, 'no-controller.json')
const noControllerHost = makeHost(noControllerStore, 'workspace-write', {
  workspaces: [peerWorkspace],
  titles: peerTitles,
  sessionController: false,
})
plugin.apply(noControllerHost.ctx, configFor('no-controller', noControllerStore, { relayHubOnly: false }))
for (const id of [peerIds[0], peerIds[1]]) {
  noControllerHost.sessions.set(id, sessionOf(id))
  noControllerHost.addAgent(id)
  await noControllerHost.emit('agent/created', { agent: noControllerHost.agents.get(id), source: 'startup' })
}
const noControllerTell = noControllerHost.toolsOf(peerIds[0]).find((tool) => tool.name === 'tell_session')
const noController = await noControllerTell.execute({ peer: 'cTrader', task: 'x' }, { agent: { id: peerIds[0] } })
check('without the resume owner the delivery is refused, not thrown',
  noController.ok === false && noController.error === 'no-session-controller', noController)

// A store the plugin cannot trust is reported to the panel, never overwritten.
const brokenRelayFile = path.join(root, 'broken-relay.json')
fs.writeFileSync(brokenRelayFile, 'not json at all')
const storeHost = makeHost(path.join(root, 'store-host.json'))
plugin.apply(storeHost.ctx, { storePath: path.join(root, 'store-host.json'), relayStorePath: brokenRelayFile })
const brokenConfig = await storeHost.call('GET', relayModule.CONFIG_ROUTE + '?sessionId=' + parentId)
check('a broken ledger is reported to the panel',
  brokenConfig.status === 200 && typeof brokenConfig.body?.value?.storeProblem === 'string', brokenConfig.body?.value)
const brokenPut = await storeHost.call('PUT', relayModule.CONFIG_ROUTE, { sessionId: parentId, hub: null })
check('a broken ledger refuses writes with 503', brokenPut.status === 503, brokenPut.body)
check('a broken ledger is never overwritten', fs.readFileSync(brokenRelayFile, 'utf8') === 'not json at all')

// A relay left waiting by a previous process is recovered from the durable log.
const recoveryFile = path.join(root, 'recovery-relay.json')
const recoveryFrom = 'session-c3d4e5f6-0000-0000-0000-000000000001'
const recoveryTo = 'session-c3d4e5f6-0000-0000-0000-000000000002'
const recoveryWorkspace = {
  id: 'workspace-recovery',
  title: 'Recovery',
  path: root,
  sessionIds: [recoveryFrom, recoveryTo],
}
fs.writeFileSync(recoveryFile, JSON.stringify({
  version: 1,
  workspaces: {
    'workspace:workspace-recovery': {
      hub: null,
      // Left by the version that still kept a per-session label map: the store
      // must load this file anyway, and drop the retired field on its next write.
      labels: { [recoveryFrom]: { name: 'Old name', role: 'retired role' } },
      settings: {},
      relays: [{
        relayId: 7,
        from: recoveryFrom,
        to: recoveryTo,
        state: 'waiting',
        at: Date.now(),
        task: 'work interrupted',
        messageId: 'message-recovered',
        insertedSeq: 1,
        chain: ['c3d4e5f6-0000'],
        hops: 1,
      }],
    },
  },
}))
const recoveryHost = makeHost(path.join(root, 'recovery-store.json'), 'workspace-write', { workspaces: [recoveryWorkspace] })
const recoverySession = sessionOf(recoveryTo)
recoverySession.append('agent/inbox/spliced', { 'next-turn': [{ id: 'message-recovered' }] })
recoverySession.append('turn/start', { turn: 5 })
recoverySession.append('user/message', { id: 'message-recovered', role: 'user', content: [{ type: 'text', text: 'work interrupted' }] })
recoverySession.append('assistant/message', {
  turn: 5,
  step: 1,
  message: { role: 'assistant', content: [{ type: 'text', text: 'I had finished before the restart.' }] },
})
recoverySession.append('turn/end', { turn: 5, reason: { kind: 'completed' } })
recoveryHost.sessions.set(recoveryFrom, sessionOf(recoveryFrom))
recoveryHost.sessions.set(recoveryTo, recoverySession)
recoveryHost.addAgent(recoveryFrom)
plugin.apply(recoveryHost.ctx, {
  storePath: path.join(root, 'recovery-store.json'),
  relayStorePath: recoveryFile,
})
await waitFor(() => recoveryHost.inboxOf(recoveryFrom).length >= 1)
check('a relay left waiting is answered from the durable log after a restart',
  String(recoveryHost.inboxOf(recoveryFrom)[0]?.content?.[0]?.text).includes('I had finished before the restart'),
  recoveryHost.inboxOf(recoveryFrom).map((message) => String(message.content?.[0]?.text).slice(0, 90)))
// The answer is delivered before the ledger write, which is fire-and-forget by
// design: wait for the settled file instead of reading it once, so a slow write
// cannot outlive the cleanup below.
const recoveryRecord = () => {
  try {
    return JSON.parse(fs.readFileSync(recoveryFile, 'utf8')).workspaces['workspace:workspace-recovery']
  } catch {
    return null
  }
}
await waitFor(() => recoveryRecord()?.relays?.[0]?.state === 'answered')
check('the recovered relay is closed in the ledger', recoveryRecord()?.relays?.[0]?.state === 'answered')
check('a file carrying the retired label map loads, and the next write drops it',
  recoveryRecord()?.labels === undefined)

// A record that cannot say where its request landed cannot be matched with a turn.
// It must be closed, not adopted into a slot that is never released.
const orphanFile = path.join(root, 'orphan-relay.json')
fs.writeFileSync(orphanFile, JSON.stringify({
  version: 1,
  workspaces: {
    'workspace:workspace-recovery': {
      hub: null,
      settings: {},
      relays: [{
        relayId: 8,
        from: recoveryFrom,
        to: recoveryTo,
        state: 'waiting',
        at: Date.now(),
        task: 'request with no position',
        messageId: 'message-orphan',
        chain: ['c3d4e5f6-0000'],
        hops: 1,
      }],
    },
  },
}))
const orphanHost = makeHost(path.join(root, 'orphan-store.json'), 'workspace-write', { workspaces: [recoveryWorkspace] })
orphanHost.sessions.set(recoveryFrom, sessionOf(recoveryFrom))
orphanHost.sessions.set(recoveryTo, sessionOf(recoveryTo))
orphanHost.addAgent(recoveryFrom)
plugin.apply(orphanHost.ctx, { storePath: path.join(root, 'orphan-store.json'), relayStorePath: orphanFile })
const orphanRecord = () => {
  try {
    return JSON.parse(fs.readFileSync(orphanFile, 'utf8')).workspaces['workspace:workspace-recovery']
  } catch {
    return null
  }
}
await waitFor(() => orphanRecord()?.relays?.[0]?.state === 'expired')
check('a waiting relay whose request position is unknown is closed, not left in flight',
  orphanRecord()?.relays?.[0]?.state === 'expired'
  && orphanRecord()?.relays?.[0]?.reason === 'request-position-unknown'
  && orphanHost.inboxOf(recoveryFrom).length === 0,
  { entry: orphanRecord()?.relays?.[0], answers: orphanHost.inboxOf(recoveryFrom).length })

// ------------------------------------------------------- work needs a plan
// The plugin's own defaults: the relay goes through the hub, and the hub may not ask
// anyone anything before the person has approved a plan.
const planIds = [0, 1, 2, 3].map((n) => `session-9140e00${n}-0000-0000-0000-000000000000`)
const planWorkspace = { id: 'workspace-plan', title: 'Planned', path: root, sessionIds: planIds }
const planHost = makeHost(path.join(root, 'plan-store'), 'workspace-write', { workspaces: [planWorkspace] })
plugin.apply(planHost.ctx, {
  storePath: path.join(root, 'plan-directories.json'),
  relayStorePath: path.join(root, 'plan-relay.json'),
})
for (const id of planIds) {
  planHost.sessions.set(id, sessionOf(id))
  planHost.addAgent(id)
  await planHost.emit('agent/created', { agent: planHost.agents.get(id), source: 'startup' })
}
// `sessionIds` is display order: the hub the plugin elects is the oldest session.
const planHub = planIds[planIds.length - 1]
const planMember = planIds[0]
const planReporter = planIds[2]
const asPlanHub = { agent: { id: planHub } }
const planTool = planHost.toolsOf(planHub).find((tool) => tool.name === 'relay_plan')
const planTell = planHost.toolsOf(planHub).find((tool) => tool.name === 'tell_session')
const planOf = async () => {
  const answer = await planHost.call('GET', relayModule.PLAN_ROUTE + '?sessionId=' + planHub)
  return answer.body?.value
}
const planLedger = async () => {
  const answer = await planHost.call('GET', relayModule.LEDGER_ROUTE + '?sessionId=' + planHub)
  return answer.body?.value?.relays ?? []
}
/** Drive one session's turns, the way a working session produces them. */
const planTurns = async (id, first, count, text = 'done') => {
  for (let index = 0; index < count; index += 1) {
    const turn = first + index
    await planHost.advance(id, 'turn/start', { turn })
    await planHost.advance(id, 'assistant/message', {
      turn, step: 1, message: { role: 'assistant', content: [{ type: 'text', text }] },
    })
    await planHost.advance(id, 'turn/end', { turn, reason: { kind: 'completed' } })
  }
}
check('the plan tool is registered in every agent scope, the members included',
  planIds.every((id) => planHost.toolsOf(id).some((tool) => tool.name === 'relay_plan')))
// The person asked for something: that message is the mandate a plan answers.
planHost.sessions.get(planHub).append('user/message', {
  id: 'person-asked-1',
  role: 'user',
  content: [{ type: 'text', text: 'Ask everyone whether the bot is working' }],
  source: { kind: 'user', rpcId: 'rpc-1' },
})
const beforePlan = await planTell.execute({ peer: planMember, task: 'status?' }, asPlanHub)
check('with no approved plan the hub may not ask anyone anything',
  beforePlan.ok === false && beforePlan.error === 'plan-required'
  && String(beforePlan.hint).includes('relay_plan') && planHost.inboxOf(planMember).length === 0, beforePlan)
await new Promise((resolve) => setTimeout(resolve, 150))
check('the refusal is recorded for the panel, and nobody was woken',
  (await planLedger()).some((entry) => entry.state === 'refused' && entry.reason === 'plan-required'),
  (await planLedger()).map((entry) => [entry.state, entry.reason]))
// The default level is the strict one: a member answers and reports in its closing message,
// and starts nothing by itself — not even a report of its own.
const reporterTell = planHost.toolsOf(planReporter).find((tool) => tool.name === 'tell_session')
const strictReport = await reporterTell.execute({ peer: planHub, task: 'I report it' }, { agent: { id: planReporter } })
check('at the strict level a member starts nothing of its own, not even a report',
  strictReport.ok === false && strictReport.error === 'obey-hub'
  && String(strictReport.hint).includes('closing message')
  && planHost.inboxOf(planHub).length === 0, strictReport)
// The person can loosen it for this workspace from the panel, and the next call shows the
// level was the only thing that changed.
const loosened = await planHost.call('PUT', relayModule.CONFIG_ROUTE, {
  sessionId: planHub, settings: { obedience: 'balanced' },
})
const memberReport = await reporterTell.execute({ peer: planHub, task: 'I report it' }, { agent: { id: planReporter } })
check('a looser level lets a member report to the hub while no plan is in force',
  loosened.status === 200 && loosened.body?.value?.settings?.obedience === 'balanced'
  && memberReport.ok === true && planHost.inboxOf(planHub).length === 1,
  { settings: loosened.body?.value?.settings, relay: memberReport.error ?? memberReport.relayId })
// The hub reads it, which closes that relay and frees its slot for the plan below.
await planTurns(planHub, 60, 1, 'read')
await new Promise((resolve) => setTimeout(resolve, 150))
const filed = await planTool.execute({
  request: 'Ask everyone whether the bot is working',
  steps: [
    { peer: planMember, ask: 'is the MT5 bot responding?' },
    { peer: planIds[1], ask: 'is the cTrader bot responding?' },
  ],
}, asPlanHub)
check('the hub files a plan that quotes the person and names its steps',
  filed.ok === true && filed.state === 'proposed' && filed.steps === 2 && filed.budget === 4
  && String(filed.note).includes('review card'), filed)
const whileProposed = await planTell.execute({ peer: planMember, task: 'status?', step: 1 }, asPlanHub)
check('a filed plan authorizes nothing until the person approves it',
  whileProposed.ok === false && whileProposed.error === 'plan-waiting-approval', whileProposed)
// A member's relay does not serve a step, so it is not the hub's problem to file one.
// The tool cannot approve what it filed, and the person's own message that asked for the
// work is not the authorization for it either: the plugin wants a word from them that
// comes *after* the plan. The panel route is the other writer.
const forgedAction = await planTool.execute({ action: 'approve' }, asPlanHub)
check('the request that filed a plan is not its authorization',
  forgedAction.ok === false && forgedAction.error === 'plan-no-answer', forgedAction)
const planRead = await planOf()
check('the panel reads the plan, its budget and the switch',
  planRead?.plan?.state === 'proposed' && planRead?.plan?.steps?.length === 2
  && planRead?.planGate === true && planRead?.perStep === 2 && planRead?.hub === planHub, planRead)
const approved = await planHost.call('POST', relayModule.PLAN_ROUTE, {
  sessionId: planHub, action: 'approve', planId: filed.planId,
})
check('the person approves the plan from the panel, and the hub is told',
  approved.status === 200 && approved.body?.value?.state === 'approved' && approved.body?.value?.toldTheHub === true
  && String(planHost.inboxOf(planHub).at(-1)?.content?.[0]?.text).includes('APPROVED'),
  { answer: approved.body?.value?.state, told: String(planHost.inboxOf(planHub).at(-1)?.content?.[0]?.text).slice(0, 60) })
const wrongPlan = await planHost.call('POST', relayModule.PLAN_ROUTE, {
  sessionId: planHub, action: 'approve', planId: filed.planId + 7,
})
check('a decision about another plan is refused instead of applied',
  wrongPlan.status === 409 && wrongPlan.body?.error?.code === 'plan-changed', wrongPlan)
const stepOne = await planTell.execute({ peer: planMember, task: 'status?', step: 1 }, asPlanHub)
check('an approved plan opens the relay, and the relay names its step',
  stepOne.ok === true && Number.isSafeInteger(stepOne.relayId) && planHost.inboxOf(planMember).length === 1, stepOne)
const offPlan = await planTell.execute({ peer: planMember, task: 'something else', step: 3 }, asPlanHub)
check('a relay outside the plan is refused, and the refusal lists the steps',
  offPlan.ok === false && offPlan.error === 'plan-step-unknown' && String(offPlan.detail).includes('1:'), offPlan)
const noStep = await planTell.execute({ peer: planMember, task: 'something else' }, asPlanHub)
check('a relay with no step is refused while a plan is in force',
  noStep.ok === false && noStep.error === 'plan-step-missing', noStep)
const stepOneAgain = await planTell.execute({ peer: planMember, task: 'reply', step: 1 }, asPlanHub)
const stepOneTooMany = await planTell.execute({ peer: planMember, task: 'again', step: 1 }, asPlanHub)
check('one step is worth two relays, and then it is spent',
  stepOneAgain.ok === true && stepOneTooMany.ok === false && stepOneTooMany.error === 'plan-step-spent',
  { second: stepOneAgain.ok, third: stepOneTooMany.error })
const stepTwoFirst = await planTell.execute({ peer: planIds[1], task: 'status?', step: 2 }, asPlanHub)
const stepTwoSecond = await planTell.execute({ peer: planIds[1], task: 'reply', step: 2 }, asPlanHub)
check('the second step spends the rest of the budget',
  stepTwoFirst.ok === true && stepTwoSecond.ok === true,
  { first: stepTwoFirst.error, second: stepTwoSecond.error })
const memberOverBudget = await planHost.toolsOf(planReporter).find((tool) => tool.name === 'tell_session')
  .execute({ peer: planHub, task: 'one more question' }, { agent: { id: planReporter } })
check('a spent plan stops the members too, not only the hub',
  memberOverBudget.ok === false && memberOverBudget.error === 'plan-exhausted', memberOverBudget)
// The approved plan's relays are still in flight; let their turns close, so what follows
// is measured by the plan and not by the in-flight guard.
await planTurns(planMember, 70, 3)
await planTurns(planIds[1], 80, 3)
await new Promise((resolve) => setTimeout(resolve, 250))
// The person speaks again after the plan was approved. The plan is not revoked by that:
// it is bounded by its own steps and budget, the person can close it from the panel, and
// a hub whose work has changed files a new one. Taking the approval back on any later
// message is what left a real workspace with three plans and none of them running.
planHost.sessions.get(planHub).append('user/message', {
  id: 'person-asked-2',
  role: 'user',
  content: [{ type: 'text', text: 'And then?' }],
  source: { kind: 'user', rpcId: 'rpc-2' },
})
const afterNewWord = await planTell.execute({ peer: planMember, task: 'reply', step: 1 }, asPlanHub)
check('an approved plan survives the next thing the person says, and stops at its budget',
  afterNewWord.ok === false && afterNewWord.error === 'plan-exhausted', afterNewWord)
// A new plan answers the new request. The hub cannot authorize its own plan: what it can
// do is record the authorization the person gave it, and only once they have given it.
const refiled = await planTool.execute({
  request: 'And then?',
  steps: [{ peer: planMember, ask: 'status?' }],
}, asPlanHub)
check('the next plan is filed against the new request, with a new id',
  refiled.ok === true && refiled.planId === filed.planId + 1 && refiled.state === 'proposed', refiled)
const premature = await planTool.execute({ action: 'approve' }, asPlanHub)
check('the hub cannot authorize a plan the person has not answered',
  premature.ok === false && premature.error === 'plan-no-answer', premature)
planHost.sessions.get(planHub).append('user/message', {
  id: 'person-asked-3',
  role: 'user',
  content: [{ type: 'text', text: 'go ahead' }],
  source: { kind: 'user', rpcId: 'rpc-3' },
})
const authorized = await planTool.execute({ action: 'approve' }, asPlanHub)
check("the person's word in the conversation authorizes the plan",
  authorized.ok === true && authorized.state === 'approved'
  && (await planOf())?.plan?.decidedBy === 'chat', authorized)
const afterChatApproval = await planTell.execute({ peer: planMember, task: 'status?', step: 1 }, asPlanHub)
check('a plan authorized in the conversation opens the relay',
  afterChatApproval.ok === true, afterChatApproval)
// The hub may also stop the plan itself, and the panel keeps its own two decisions.
const closed = await planTool.execute({ action: 'close' }, asPlanHub)
const afterClose = await planTell.execute({ peer: planMember, task: 'insist', step: 1 }, asPlanHub)
check('a plan the hub closes authorizes nothing',
  closed.ok === true && closed.state === 'closed'
  && afterClose.ok === false && afterClose.error === 'plan-required', afterClose)
const refiledAgain = await planTool.execute({
  request: 'And then?',
  steps: [{ peer: planMember, ask: 'status?' }],
}, asPlanHub)
const rejected = await planHost.call('POST', relayModule.PLAN_ROUTE, {
  sessionId: planHub, action: 'reject', planId: refiledAgain.planId,
})
const afterReject = await planTell.execute({ peer: planMember, task: 'insist', step: 1 }, asPlanHub)
check('a plan the person refuses from the panel authorizes nothing',
  rejected.body?.value?.state === 'rejected' && afterReject.ok === false && afterReject.error === 'plan-required',
  afterReject)
// The gate is a per-workspace switch, like the routing.
const openedGate = await planHost.call('PUT', relayModule.CONFIG_ROUTE, {
  sessionId: planHub, settings: { planGate: false },
})
const freeRelay = await planTell.execute({ peer: planMember, task: 'without a plan' }, asPlanHub)
check('the panel turns the gate off for one workspace',
  openedGate.status === 200 && openedGate.body?.value?.settings?.planGate === false && freeRelay.ok === true,
  { settings: openedGate.body?.value?.settings, relay: freeRelay.error ?? freeRelay.relayId })

// ------------------------------------------------ the plan review card in the chat
// A filed plan puts DSH's own review card in the hub's conversation: the person answers
// with a click, and the plugin records the outcome without the model in between.
const reviewIds = [0, 1].map((n) => `session-2e71e00${n}-0000-0000-0000-000000000000`)
const reviewWorkspace = { id: 'workspace-review', title: 'Review', path: root, sessionIds: reviewIds }
const reviewStore = path.join(root, 'review-store')
/** One answerer per asked question, in the order the plugin asked them. */
const reviewAnswers = []
const reviewHost = makeHost(reviewStore, 'workspace-write', {
  workspaces: [reviewWorkspace],
  userQuestions: () => new Promise((resolve, reject) => { reviewAnswers.push({ resolve, reject }) }),
})
plugin.apply(reviewHost.ctx, configFor('review', reviewStore, { relayPlanGate: true }))
for (const id of reviewIds) {
  reviewHost.sessions.set(id, sessionOf(id))
  reviewHost.addAgent(id)
  await reviewHost.emit('agent/created', { agent: reviewHost.agents.get(id), source: 'startup' })
}
const reviewHub = reviewIds[reviewIds.length - 1]
const reviewMember = reviewIds[0]
const asReviewHub = { agent: { id: reviewHub } }
const reviewPlanTool = reviewHost.toolsOf(reviewHub).find((tool) => tool.name === 'relay_plan')
const reviewTell = reviewHost.toolsOf(reviewHub).find((tool) => tool.name === 'tell_session')
const reviewPlan = async () => {
  const answer = await reviewHost.call('GET', relayModule.PLAN_ROUTE + '?workspaceId=workspace-review')
  return answer.body?.value?.plan
}
reviewHost.sessions.get(reviewHub).append('user/message', {
  id: 'person-asked-review',
  role: 'user',
  content: [{ type: 'text', text: 'coordinate the two apps' }],
  source: { kind: 'user', rpcId: 'rpc-review' },
})
const reviewFiled = reviewPlanTool.execute({
  request: 'coordinate the two apps',
  steps: [{ peer: reviewMember, ask: 'the API list, please' }],
}, asReviewHub)
await waitFor(() => reviewHost.askedQuestions.length === 1)
const reviewQuestion = reviewHost.askedQuestions[0]?.questions?.[0]
check('filing a plan asks the person with a review card in the conversation',
  // By default the plan is read in the card itself: no presentation intent, so the
  // platform renders the generic card with the detail and the two buttons together.
  reviewQuestion?.intent === undefined
  && reviewQuestion?.options?.map((option) => option.label).join(',') === 'Approve (Recommended),Refuse'
  && String(reviewQuestion?.detail).includes('the API list, please')
  && String(reviewQuestion?.detail).includes('Budget:'),
  reviewQuestion)
const whileReviewing = await reviewTell.execute({ peer: reviewMember, task: 'status?', step: 1 }, asReviewHub)
check('a plan under review delivers nothing yet',
  whileReviewing.ok === false && whileReviewing.error === 'plan-waiting-approval', whileReviewing)
// The person clicks Approve, and the call that asked for the review returns the decision.
// The platform hands back the label it was given, marker included; the verdict is read
// through the marker, which is why this and the bare label both approve.
reviewAnswers[0].resolve({ answers: [{ id: 'relay-plan-review', selected: ['Approve (Recommended)'] }] })
const approvedCard = await reviewFiled
check('approving the card opens the plan and tells the hub in the same turn',
  approvedCard.ok === true && approvedCard.state === 'approved'
  && String(approvedCard.note).includes('Approved by the person')
  && (await reviewPlan())?.decidedBy === 'review',
  { card: approvedCard.state, plan: (await reviewPlan())?.decidedBy })
const afterCard = await reviewTell.execute({ peer: reviewMember, task: 'status?', step: 1 }, asReviewHub)
check('the relay the card authorized runs', afterCard.ok === true, afterCard)
// A second plan, refused from the card, and a note with it.
const secondFiled = reviewPlanTool.execute({
  request: 'coordinate the two apps',
  steps: [{ peer: reviewMember, ask: 'the API list, please' }],
}, asReviewHub)
await waitFor(() => reviewHost.askedQuestions.length === 2)
reviewAnswers[1].resolve({ answers: [{ id: 'relay-plan-review', selected: ['Refuse'], custom: 'first ask them what they already have' }] })
const refusedCard = await secondFiled
check('refusing the card carries the person\'s words back to the hub',
  refusedCard.ok === true && refusedCard.state === 'rejected'
  && String(refusedCard.note).includes('first ask them what they already have')
  && (await reviewPlan())?.state === 'rejected',
  { card: refusedCard.state, plan: (await reviewPlan())?.state })
// The person can ask for the plan in the side panel instead, which is the platform's own
// plan-review presentation: the document beside the conversation, the buttons in the card.
const sidebarChoice = await reviewHost.call('PUT', relayModule.CONFIG_ROUTE, {
  sessionId: reviewHub, settings: { planCard: 'sidebar' },
})
const thirdFiled = reviewPlanTool.execute({
  request: 'coordinate the two apps',
  steps: [{ peer: reviewMember, ask: 'the API list, please' }],
}, asReviewHub)
await waitFor(() => reviewHost.askedQuestions.length === 3)
const sidebarQuestion = reviewHost.askedQuestions[2]?.questions?.[0]
check('the plan can be read in the side panel instead',
  sidebarChoice.status === 200 && sidebarChoice.body?.value?.settings?.planCard === 'sidebar'
  && sidebarQuestion?.intent?.kind === 'plan-review'
  && sidebarQuestion?.intent?.approve === 'Approve (Recommended)',
  { settings: sidebarChoice.body?.value?.settings, intent: sidebarQuestion?.intent })
await reviewHost.call('PUT', relayModule.CONFIG_ROUTE, { sessionId: reviewHub, settings: { planCard: 'chat' } })
reviewAnswers[2].reject(new Error('ASK_CANCELLED'))
const dismissedCard = await thirdFiled
check('a dismissed review authorizes nothing',
  dismissedCard.ok === true && dismissedCard.state === 'proposed'
  && (await reviewPlan())?.state === 'proposed', { card: dismissedCard.state, plan: (await reviewPlan())?.state })
// A light decision is the hub's to take: it is recorded, nobody is interrupted, and the
// person is shown it when the plan ends.
const decisionTool = reviewHost.toolsOf(reviewHub).find((tool) => tool.name === 'relay_decision')
const lightDecision = await decisionTool.execute({
  question: 'Keep the RequireZdr switch in the interface?',
  chosen: 'Remove it',
  why: 'the service already enforces ZDR',
  weight: 'light',
}, asReviewHub)
const reviewDecisions = async () => {
  const answer = await reviewHost.call('GET', relayModule.PLAN_ROUTE + '?workspaceId=workspace-review')
  return answer.body?.value?.decisions ?? []
}
check('a light decision is taken and recorded without stopping anyone',
  lightDecision.ok === true && Number.isSafeInteger(lightDecision.decisionId)
  && reviewHost.askedQuestions.length === 3
  && (await reviewDecisions()).some((entry) => entry.chosen === 'Remove it' && entry.weight === 'light'),
  { decision: lightDecision.decisionId, asked: reviewHost.askedQuestions.length })
// A structural decision is not the hub's: the person is asked before anything depends on it.
const structuralFlight = decisionTool.execute({
  question: 'Which database for the audit log?',
  chosen: 'SQLite',
  why: 'simplest to ship',
  weight: 'structural',
  alternatives: ['Postgres', 'None'],
}, asReviewHub)
await waitFor(() => reviewHost.askedQuestions.length === 4)
const structuralQuestion = reviewHost.askedQuestions[3]?.questions?.[0]
check('a structural decision is asked, with the recommendation and the alternatives',
  structuralQuestion?.options?.map((option) => option.label).join(' | ') === 'SQLite (Recommended) | Postgres | None',
  structuralQuestion)
reviewAnswers[3].resolve({ answers: [{ id: 'relay-decision', selected: ['Postgres'] }] })
const structuralDecision = await structuralFlight
check('the answer recorded is the person\'s, not the recommendation',
  structuralDecision.ok === true && structuralDecision.chosen === 'Postgres'
  && (await reviewDecisions()).some((entry) => entry.question.startsWith('Which database') && entry.chosen === 'Postgres' && entry.source === 'person'),
  structuralDecision)
// Closing the plan is the end of the work: what was decided for the person is shown then.
const closingPlan = reviewPlanTool.execute({ action: 'close' }, asReviewHub)
await waitFor(() => reviewHost.askedQuestions.length === 5)
const reviewQuestionAsked = reviewHost.askedQuestions[4]?.questions?.[0]
check('closing the plan shows the person every decision taken for them',
  reviewQuestionAsked?.id === 'relay-decision-review'
  && String(reviewQuestionAsked?.detail).includes('Keep the RequireZdr switch in the interface?')
  && reviewQuestionAsked?.options?.map((option) => option.label).join(',') === 'Everything is fine,I want to change something',
  reviewQuestionAsked)
reviewAnswers[4].resolve({ answers: [{ id: 'relay-decision-review', selected: ['Everything is fine'] }] })
const closedPlan = await closingPlan
check('confirming closes those decisions',
  closedPlan.ok === true && closedPlan.reviewed === 1
  && (await reviewDecisions()).every((entry) => entry.reviewedAt !== null),
  { reviewed: closedPlan.reviewed })
const nothingOpen = await decisionTool.execute({ action: 'review' }, asReviewHub)
check('a review with nothing open asks nothing',
  nothingOpen.ok === true && nothingOpen.reviewed === 0 && reviewHost.askedQuestions.length === 5, nothingOpen)

// ------------------------------------------- the card speaks the person's language
// The frame of the card — its title, the request label, the budget line, the two buttons —
// is the plugin's own prose, and it used to arrive in English whatever the person wrote.
// The language is declared by the hub or read from the request it quotes, and never guessed
// where neither says anything.
const italianFiled = reviewPlanTool.execute({
  request: 'Ciao, l\'applicazione windows e\' indipendente e fa le sue chiamate ad open router. Bisogna chiedere all\'app windows di che API ha bisogno.',
  steps: [{ peer: reviewMember, ask: 'la lista delle API' }],
}, asReviewHub)
await waitFor(() => reviewHost.askedQuestions.length === 6)
const italianCard = reviewHost.askedQuestions[5]?.questions?.[0]
check('a card follows the language of the request it quotes',
  italianCard?.options?.map((option) => option.label).join(',') === 'Approva (Recommended),Rifiuta'
  && String(italianCard?.question).includes('Approvi il piano')
  && String(italianCard?.detail).includes('Richiesta:'),
  { labels: italianCard?.options?.map((option) => option.label), question: italianCard?.question })
reviewAnswers[5].resolve({ answers: [{ id: 'relay-plan-review', selected: ['Approva'] }] })
const italianApproved = await italianFiled
check('the card\'s own word is what approves it',
  italianApproved.ok === true && italianApproved.state === 'approved', italianApproved)

// A hub that declares the language wins over what the request looks like.
const declaredFiled = reviewPlanTool.execute({
  request: 'coordinate the two apps',
  language: 'it',
  steps: [{ peer: reviewMember, ask: 'la lista delle API' }],
}, asReviewHub)
await waitFor(() => reviewHost.askedQuestions.length === 7)
const declaredCard = reviewHost.askedQuestions[6]?.questions?.[0]
reviewAnswers[6].reject(new Error('ASK_CANCELLED'))
await declaredFiled
check('a declared language decides the card',
  declaredCard?.options?.map((option) => option.label).join(',') === 'Approva (Recommended),Rifiuta',
  { declared: declaredCard?.options?.map((option) => option.label) })

// The decisions review is the same card family: it belongs to the plan in force, and it
// speaks the language that plan carries.
const italianDecision = await decisionTool.execute({
  question: 'Manteniamo il flag RequireZdr?',
  chosen: 'Lo togliamo',
  weight: 'light',
}, asReviewHub)
const italianReview = decisionTool.execute({ action: 'review' }, asReviewHub)
await waitFor(() => reviewHost.askedQuestions.length === 8)
const italianReviewCard = reviewHost.askedQuestions[7]?.questions?.[0]
check('the review of the decisions follows the plan\'s language',
  italianDecision.ok === true
  && italianReviewCard?.options?.map((option) => option.label).join(',') === 'Va tutto bene,Voglio cambiare qualcosa'
  && String(italianReviewCard?.detail).includes('Manteniamo il flag RequireZdr?'),
  { labels: italianReviewCard?.options?.map((option) => option.label) })
reviewAnswers[7].resolve({ answers: [{ id: 'relay-decision-review', selected: ['Va tutto bene'] }] })
await italianReview

// A language this plugin does not write is not guessed at: the card falls back to English.
const unsupportedFiled = reviewPlanTool.execute({
  request: 'coordinate the two apps',
  language: 'fr',
  steps: [{ peer: reviewMember, ask: 'the API list, please' }],
}, asReviewHub)
await waitFor(() => reviewHost.askedQuestions.length === 9)
const unsupportedCard = reviewHost.askedQuestions[8]?.questions?.[0]
reviewAnswers[8].reject(new Error('ASK_CANCELLED'))
await unsupportedFiled
// The preselection is a switch: off, the card arrives with nothing chosen and the person
// makes the click the gate had before the choice existed.
const deliberate = await reviewHost.call('PUT', relayModule.CONFIG_ROUTE, {
  sessionId: reviewHub, settings: { planPreselect: false },
})
const bareFiled = reviewPlanTool.execute({
  request: 'coordinate the two apps',
  steps: [{ peer: reviewMember, ask: 'the API list, please' }],
}, asReviewHub)
await waitFor(() => reviewHost.askedQuestions.length === 10)
const bareCard = reviewHost.askedQuestions[9]?.questions?.[0]
reviewAnswers[9].reject(new Error('ASK_CANCELLED'))
await bareFiled
check('the preselection is the person\'s to switch off',
  deliberate.status === 200 && deliberate.body?.value?.settings?.planPreselect === false
  && bareCard?.options?.map((option) => option.label).join(',') === 'Approve,Refuse',
  { settings: deliberate.body?.value?.settings, labels: bareCard?.options?.map((option) => option.label) })
check('an unsupported declared language falls back to English',
  unsupportedCard?.options?.map((option) => option.label).join(',') === 'Approve (Recommended),Refuse',
  { unsupported: unsupportedCard?.options?.map((option) => option.label) })

// ------------------------------------------------------------- initiative, by level
// The person chooses how much a sibling may decide on its own. The default is the strict
// level: a member does what the hub asked, answers in its closing message, and starts
// nothing. The prompt says so, and the tools refuse the two things a prompt alone cannot.
const levelIds = [0, 1].map((n) => `session-7b3d00${n}-0000-0000-0000-000000000000`)
const levelWorkspace = { id: 'workspace-level', title: 'Level', path: root, sessionIds: levelIds }
const levelStore = path.join(root, 'level-store')
const levelHost = makeHost(levelStore, 'workspace-write', { workspaces: [levelWorkspace] })
plugin.apply(levelHost.ctx, {
  storePath: path.join(root, 'level-directories.json'),
  relayStorePath: path.join(root, 'level-relay.json'),
})
for (const id of levelIds) {
  levelHost.sessions.set(id, sessionOf(id))
  levelHost.addAgent(id)
  await levelHost.emit('agent/created', { agent: levelHost.agents.get(id), source: 'startup' })
}
const levelHub = levelIds[levelIds.length - 1]
const levelMember = levelIds[0]
const asLevelMember = { agent: { id: levelMember } }
const asLevelHub = { agent: { id: levelHub } }
const levelTools = (id) => levelHost.toolsOf(id)
const memberTell = levelTools(levelMember).find((tool) => tool.name === 'tell_session')
const memberPlan = levelTools(levelMember).find((tool) => tool.name === 'relay_plan')
const memberDecision = levelTools(levelMember).find((tool) => tool.name === 'relay_decision')
const hubDecision = levelTools(levelHub).find((tool) => tool.name === 'relay_decision')
const memberOwnRelay = await memberTell.execute({ peer: levelHub, task: 'a question of my own' }, asLevelMember)
check('the default level is the strict one: a member starts nothing',
  memberOwnRelay.ok === false && memberOwnRelay.error === 'obey-hub', memberOwnRelay)
const memberFiled = await memberPlan.execute({
  request: 'a request of my own',
  steps: [{ peer: levelHub, ask: 'something' }],
}, asLevelMember)
const memberDecided = await memberDecision.execute({
  question: 'a choice of my own',
  chosen: 'mine',
  weight: 'light',
}, asLevelMember)
check('at the strict level a member neither plans nor decides',
  memberFiled.ok === false && memberFiled.error === 'obey-hub-plan'
  && memberDecided.ok === false && memberDecided.error === 'obey-hub-plan',
  { plan: memberFiled.error, decision: memberDecided.error })
const hubDecided = await hubDecision.execute({
  question: 'Which store for the audit log?',
  chosen: 'the existing one',
  weight: 'light',
}, asLevelHub)
check('the hub is untouched by the level: it still decides the light things',
  hubDecided.ok === true, hubDecided)
// The prompt is where the level is actually felt, so it has to say it.
const levelNotice = () => peerNotices(levelHost).filter((entry) => entry.id === levelMember).pop()?.contribution?.text() ?? ''
check('the strict level is stated in the member\'s own prompt',
  levelNotice().includes('Follow the hub and take no initiative of your own'),
  levelNotice().slice(-260))
const badLevel = await levelHost.call('PUT', relayModule.CONFIG_ROUTE, {
  sessionId: levelHub, settings: { obedience: 'sometimes' },
})
check('a level the plugin cannot act on is refused, not stored',
  badLevel.status === 400, { status: badLevel.status, body: badLevel.body })
const freeLevel = await levelHost.call('PUT', relayModule.CONFIG_ROUTE, {
  sessionId: levelHub, settings: { obedience: 'free' },
})
await waitFor(() => levelNotice().includes('You may start work of your own'))
check('the level reaches the prompt when the person changes it',
  freeLevel.status === 200 && freeLevel.body?.value?.settings?.obedience === 'free'
  && levelNotice().includes('You may start work of your own'),
  { settings: freeLevel.body?.value?.settings, notice: levelNotice().slice(-260) })

// ------------------------------------------------------------------ cleanup
for (const dispose of [
  ...host.effects,
  ...brokenHost.effects,
  ...adoptHost.effects,
  ...readOnlyHost.effects,
  ...peerHost.effects,
  ...hopHost.effects,
  ...storeHost.effects,
  ...noControllerHost.effects,
  ...recoveryHost.effects,
].reverse()) {
  try {
    dispose()
  } catch (error) {
    console.log('     [cleanup] ' + error.message)
  }
}
fs.rmSync(root, { recursive: true, force: true })
check('the temporary directory is gone', !fs.existsSync(root))
const realRelayAfter = fs.existsSync(realRelayFile) ? fs.readFileSync(realRelayFile, 'utf8') : null
// The live application shares this file: it may legitimately add a workspace or a relay
// while this suite runs, which a byte comparison would call a failure. What may never
// appear is a workspace of this suite - a test host pointed at the real path replaces the
// file with its own fixtures, and that would take the real workspaces away.
const ledgerKeys = (text) => {
  try {
    return new Set(Object.keys(JSON.parse(text)?.workspaces ?? {}))
  } catch {
    return null
  }
}
const testWorkspace = (key) => /^workspace-(plan|review|level|peer|fan|guard|race|queue|closed|hop|recovery)$/.test(key)
const keysBefore = realRelayBefore === null ? new Set() : ledgerKeys(realRelayBefore) ?? new Set()
const keysAfter = realRelayAfter === null ? null : ledgerKeys(realRelayAfter)
check('no test host ever wrote the installation ledger',
  realRelayAfter === null
  || (keysAfter !== null
    && [...keysBefore].every((key) => keysAfter.has(key))
    && ![...keysAfter].some((key) => testWorkspace(key))),
  { before: [...keysBefore], after: keysAfter === null ? null : [...keysAfter] })

console.log(failed === 0 ? 'ALL HOST CHECKS PASSED' : failed + ' HOST CHECK(S) FAILED')
process.exitCode = failed === 0 ? 0 : 1
