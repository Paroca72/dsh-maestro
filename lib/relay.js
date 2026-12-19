/**
 * Cross-session relay (Host half).
 *
 * A session of a workspace hands a task to a sibling session and gets the answer
 * back. The delivery spine is the one the Harness already uses for a person's own
 * prompt: resolve the target's Agent, build an attributed user message, hand it to
 * `agent.followup`. This module adds what the Harness does not have between
 * sibling sessions — addressing by name, the workspace boundary, chain guards, and
 * the return leg.
 *
 * Decisions this module implements, all approved before any code:
 *
 * - a relay is delivered **only to a live session**; a closed one is reported
 *   instead of being resumed, so no unattended turn is ever paid for;
 * - a relay carries the Harness's own `agent-message`/`relay` attribution, so the
 *   recipient's chat shows who asked rather than showing the person's own words;
 * - the answer is the recipient's own closing text of the turn that claimed the
 *   request, delivered back as another relay; the recipient needs no new tool to
 *   answer;
 * - a chain is bounded by hops and may not revisit a session it already crossed.
 *
 * Two facts are probed rather than assumed:
 *
 * - the message factory. `@deepseek-ai/dsh-llm` is a bare specifier the Loader
 *   resolves for a bundle installed inside a profile, but a linked bundle outside
 *   one cannot resolve it — measured, not guessed. The factory is imported lazily
 *   and the literal builder is the production path, reported by
 *   {@link messageFactoryMode}.
 * - the tool scope. A tool registered on the agent's own context is visible to that
 *   agent only; when no scoped `tools` service exists, the same definition is
 *   registered globally behind a `when` condition on the calling agent.
 *
 * @module dsh-maestro/lib/relay
 */
import { randomUUID } from 'node:crypto'
import { RequestError, message, optional, readJsonBody, send, sessionIdOf, warn } from './shared.js'
import { describePeer, effectiveHub, isLive, peerCatalogue, resolvePeer, shortId, titleOf, workspaceCatalogue, workspaceOf } from './peers.js'
import { MAX_PLAN_STEPS, PLAN_PER_STEP, createRelayStore, defaultRelayStorePath, planBudget, readConfigPatch } from './relay-store.js'
import { cardLanguage, cardStrings } from './relay-cards.js'

/** Log tag for this feature. */
const TAG = 'maestro-relay'

/** Panel routes: the workspace's peers, its configuration, its plan, and its ledger. */
export const PEERS_ROUTE = '/maestro/relay/peers'
export const CONFIG_ROUTE = '/maestro/relay/config'
export const PLAN_ROUTE = '/maestro/relay/plan'
export const LEDGER_ROUTE = '/maestro/relay/ledger'

/** Model-facing tool names. */
export const TOOLS = {
  peers: 'workspace_peers',
  tell: 'tell_session',
  ask: 'ask_session',
  askMany: 'ask_sessions',
  changes: 'peer_changes',
  plan: 'relay_plan',
  decision: 'relay_decision',
}

/** Name and order of the dynamic prompt context this feature contributes. */
const NOTICE_NAME = 'maestro-workspace-peers'
const NOTICE_ORDER = 121

/** Deployment defaults; a workspace may override them from the panel (T6). */
const DEFAULT_MAX_HOPS = 3
const DEFAULT_MAX_IN_FLIGHT = 4
const DEFAULT_ASK_TIMEOUT_MS = 120_000
/** Routing default: work goes through the hub, a peer-to-peer relay is refused. */
const DEFAULT_HUB_ONLY = true
/** Planning default: nothing is relayed until the person approves a plan. */
const DEFAULT_PLAN_GATE = true
/** Initiative default: a sibling follows the hub and decides nothing of its own. */
const DEFAULT_OBEDIENCE = 'strict'
/** Where a plan is shown when it is filed: in the conversation card, the person's own surface. */
const DEFAULT_PLAN_CARD = 'chat'

/**
 * The marker the platform reads as "take this option by default".
 *
 * Its own composer strips the marker from what the person reads, badges the option as
 * recommended, and starts the draft with it selected - so the plan card arrives with
 * *Approve* chosen and the person submits rather than searching for it. The marker is
 * English whatever language the label is in: the platform parses it, not the reader.
 */
const PRESELECTED_SUFFIX = ' (Recommended)'

/**
 * The review card a filed plan puts in the conversation, and the labels it answers with.
 *
 * The ids are the card's identity, so they never move. The labels are the card's words:
 * they come from the card's own language (see `relay-cards.js`), and the ones below are
 * only the English spelling this module compares against when it reads back an answer
 * stored by an older card.
 */
const PLAN_REVIEW_ID = 'relay-plan-review'
/** The decision cards: one asked before a structural decision, one after the work. */
const DECISION_ID = 'relay-decision'
const DECISION_REVIEW_ID = 'relay-decision-review'
/** The consent card a member's direct-user turn puts in front of the person before it may reach the hub. */
const HUB_CONSENT_ID = 'relay-hub-consent'

/** Model-facing task text is caller text with no length of its own. */
const MAX_TASK_CHARS = 20_000

/** Changed files listed from one turn's summary. */
const MAX_CHANGE_FILES = 20

/** Sessions one `ask_sessions` call may address; it is a fan-out, not a broadcast list. */
const MAX_FANOUT = 8

// ------------------------------------------------------------------ factory

/** @type {((input: object) => object) | null} */
let factory = null

/** Whether the factory import was already attempted; one attempt is enough. */
let factoryResolved = false

/** How the last message was built: the real factory or the literal fallback. */
let factoryMode = 'not-used'

/**
 * Import the Harness message factory on first use.
 *
 * @returns The factory, or `null` when this process cannot resolve it.
 */
async function loadFactory() {
  if (factoryResolved) return factory
  factoryResolved = true
  try {
    const module = await import('@deepseek-ai/dsh-llm')
    if (typeof module.createUserMessage !== 'function') throw new Error('createUserMessage export missing')
    factory = module.createUserMessage
  } catch (error) {
    warnNoContext(`the Harness message factory is unavailable (${message(error)}); using the literal builder`)
    factory = null
  }
  return factory
}

/** Warn without a plugin context, for a failure raised before one is in hand. */
function warnNoContext(text) {
  console.warn(`[${TAG}] ${text}`)
}

/**
 * Build the durable user message one session sends another.
 *
 * @param senderSessionId - Session id of the sender.
 * @param text - Model-facing text.
 * @returns The message and how it was built.
 */
export async function buildRelayMessage(senderSessionId, text, form = 'relay') {
  const content = [{ type: 'text', text }]
  const source = { kind: 'agent-message', form, senderSessionId }
  const create = await loadFactory()
  if (create !== null) {
    factoryMode = 'harness-factory'
    return { message: create({ content, source }), factoryMode }
  }
  // The literal shape mirrors what `createUserMessage` produces: one identified,
  // frozen user message whose source declares who produced it.
  factoryMode = 'literal-fallback'
  return {
    message: Object.freeze({ id: randomUUID(), role: 'user', content, source }),
    factoryMode,
  }
}

/** How the most recent message was built, for a probe to report. */
export function messageFactoryMode() {
  return factoryMode
}

// --------------------------------------------------------------------- text

/** Bound one block of caller text. */
function limit(text, max = MAX_TASK_CHARS) {
  const value = typeof text === 'string' ? text : String(text ?? '')
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`
}

/** Text blocks of one content array, joined. */
function blocksToText(blocks) {
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim()
}

/** The envelope a relayed task opens with. */
function taskEnvelope({ relayId, fromName, toName, chain, hops }) {
  return `[relay #${relayId} · ${fromName} → ${toName} · chain ${chain.join(' → ')} · hop ${hops}]`
}

/** What the recipient is told about answering. */
function taskClosing(fromName) {
  return `This request comes from the session "${fromName}", not from the person. Your closing message of this turn is delivered back to it automatically, so put the result and the evidence that matters in it. Do not guess about another session's work: ask through the relay tools instead.`
}

/** The envelope the answer opens with. */
function answerEnvelope({ relayId, fromName, toName, turn, text }) {
  return `[relay #${relayId} · answer · ${fromName} → ${toName} · turn ${turn}]\n\n${text === '' ? '(the session left no closing text)' : text}`
}

// ---------------------------------------------------------------- evidence

/** The last `workspace/changes` event of one session's log, if any. */
function lastChangesEvent(session) {
  try {
    const events = session.snapshotEvents(0)
    for (let index = events.length - 1; index >= 0; index -= 1) {
      if (events[index]?.type === 'workspace/changes') return events[index]
    }
  } catch {
    // A session that cannot be read reports no evidence rather than failing.
  }
  return null
}

/** Render one recorded change summary as model-facing text. */
function renderChanges(summary) {
  if (summary === null || summary === undefined) return null
  const files = Array.isArray(summary.files) ? summary.files : []
  const listed = files.slice(0, MAX_CHANGE_FILES).map((file) => {
    const display = file?.display ?? file?.path ?? '?'
    const added = typeof file?.added === 'number' ? `+${file.added}` : ''
    const deleted = typeof file?.deleted === 'number' ? `-${file.deleted}` : ''
    return `- ${display}${added === '' && deleted === '' ? '' : ` (${added}${added === '' || deleted === '' ? '' : ' '}${deleted})`}`
  })
  const head = `Turn ${summary.turn ?? '?'} changed ${summary.total ?? files.length} file(s) in ${summary.cwd ?? '?'}: ${typeof summary.added === 'number' ? `+${summary.added}` : '?'}/${typeof summary.deleted === 'number' ? `-${summary.deleted}` : '?'}`
  return [head, ...listed, files.length > MAX_CHANGE_FILES ? `…and ${files.length - MAX_CHANGE_FILES} more` : null]
    .filter((line) => line !== null)
    .join('\n')
}

/**
 * The sender's own last recorded change summary, as relay evidence.
 *
 * @param ctx - Plugin context.
 * @param session - The sending session.
 * @returns Model-facing text, or `null` when nothing was recorded or the recorder
 *   is not mounted.
 */
function ownChangesText(ctx, session) {
  if (session === undefined) return null
  const changes = optional(ctx, 'workspaceChanges')
  if (changes === undefined || typeof changes.summary !== 'function') return null
  const event = lastChangesEvent(session)
  if (event === null) return null
  try {
    return renderChanges(changes.summary(session.id, event.seq))
  } catch (error) {
    warn(ctx, `reading the change summary of ${session.id} failed: ${message(error)}`, TAG)
    return null
  }
}

// ---------------------------------------------------------------- delivery

/** The `turn/start` and `assistant/message` events of the flight that carries one request. */
function findInsertion(session, messageId) {
  try {
    const events = session.snapshotEvents(0)
    const tail = events.slice(Math.max(0, events.length - 60))
    for (let index = tail.length - 1; index >= 0; index -= 1) {
      const event = tail[index]
      if (event.type !== 'agent/inbox/spliced') continue
      if (JSON.stringify(event.data).includes(messageId)) return event.seq
    }
  } catch {
    // Fall back to the current end of the log.
  }
  try {
    return session.seq
  } catch {
    return 0
  }
}

/** Whether one durable event is the delivery of a given message. */
function carries(event, messageId) {
  return event?.type === 'user/message' && event.data?.id === messageId
}

/**
 * The turn that actually read one delivered request.
 *
 * A request is spliced into the target's inbox and waits there while the target is
 * busy, so the first turn to open after the splice is not the turn that reads it. In
 * a real workspace three requests queued behind one running turn were served by the
 * next three turns, one each: matching on position alone handed the first of those
 * turns every queued request, so three senders received the same text and a STOP
 * order was settled with the report of the turn before it.
 *
 * The identity of the delivered message survives the queue — the splice carries it,
 * and the `user/message` the queue yields carries the same id — so the claiming turn
 * is the one that contains that message.
 *
 * @param session - The target's session.
 * @param pending - The relay, carrying the delivered message id and its position.
 * @returns The claiming turn number, or null while the request is still queued.
 */
function claimTurn(session, pending) {
  if (Number.isSafeInteger(pending.claimedTurn)) return pending.claimedTurn
  const messageId = pending.messageId
  if (typeof messageId !== 'string' || messageId === '') return null
  let events = []
  try {
    // An unknown position is not the start of the log: from there the session's own
    // first turn would answer a request it never received.
    events = session.snapshotEvents(Number.isSafeInteger(pending.insertedSeq) ? pending.insertedSeq : 0)
  } catch {
    return null
  }
  let at = events.findIndex((event) => carries(event, messageId))
  if (at === -1) {
    // A request injected into a turn that had already opened sits before the recorded
    // position: read the whole log before declaring it unclaimed.
    try {
      events = session.snapshotEvents(0)
    } catch {
      return null
    }
    at = events.findIndex((event) => carries(event, messageId))
  }
  if (at === -1) return null
  for (let index = at; index >= 0; index -= 1) {
    if (events[index].type !== 'turn/start') continue
    const turn = events[index].data?.turn
    if (!Number.isSafeInteger(turn)) return null
    pending.claimedTurn = turn
    pending.claimedSeq = Number.isSafeInteger(events[index].seq) ? events[index].seq : null
    return turn
  }
  return null
}

/** The answer of the turn that claimed a request: the last assistant text of it. */
function answerFrom(session, pending) {
  const turn = claimTurn(session, pending)
  if (!Number.isSafeInteger(turn)) return null
  let events = []
  try {
    events = session.snapshotEvents(Number.isSafeInteger(pending.claimedSeq) ? pending.claimedSeq : 0)
  } catch {
    return null
  }
  let text = ''
  for (const event of events) {
    if (event.type !== 'assistant/message' || event.data?.turn !== turn) continue
    const candidate = blocksToText(event.data.message?.content)
    if (candidate !== '') text = candidate
  }
  return { turn, text }
}

/**
 * How far the flight carrying one request has got.
 *
 * The log is the authority rather than the live event stream: the driver can open
 * its turn before this plugin has finished arming the return leg, and a missed
 * `turn/start` notification must not leave a relay unsettled forever. The reading is
 * anchored on the claiming turn, so a queued request is never settled by the flight
 * that ran before the target read it.
 *
 * @param session - The target's session.
 * @param pending - The relay, carrying the delivered message id and its position.
 * @returns The turn that claimed the request, and whether it has ended.
 */
function progressFrom(session, pending) {
  const turn = claimTurn(session, pending)
  if (!Number.isSafeInteger(turn)) return { turn: null, done: false }
  let events = []
  try {
    events = session.snapshotEvents(Number.isSafeInteger(pending.claimedSeq) ? pending.claimedSeq : 0)
  } catch {
    return { turn, done: false }
  }
  for (const event of events) {
    if (event.type === 'turn/end' && event.data?.turn === turn) return { turn, done: true }
  }
  return { turn, done: false }
}

/** One deferred value. */
function deferred() {
  let resolve
  const promise = new Promise((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

/** Count the relays in flight in one workspace record, arming ones included. */
function countInFlight(deps, key) {
  let total = 0
  for (const pending of deps.pending.values()) {
    if ((pending.state === 'waiting' || pending.state === 'arming') && pending.key === key) total += 1
  }
  return total
}

/**
 * The chain one new relay continues, and whether it may start.
 *
 * A session serving a relay extends that chain; a session acting on its own
 * starts a fresh one. The chain is counted in the plugin, not in the model's text,
 * so a recipient cannot escape the bound by rephrasing a request.
 *
 * @param deps - Relay state.
 * @param from - Sending session id.
 * @param targetId - Target session id.
 * @returns The chain, its hop count, or a typed refusal.
 */
function chainFor(deps, from, targetId, maxHops) {
  const inbound = deps.inbound.get(from)
  const chain = inbound === undefined ? [shortId(from)] : [...inbound.chain, shortId(from)]
  const hops = inbound === undefined ? 1 : inbound.hops + 1
  if (chain.includes(shortId(targetId))) return { error: 'relay-cycle', chain, hops }
  if (hops > maxHops) return { error: 'relay-limit', chain, hops }
  return { chain, hops }
}

// --------------------------------------------------------------------- plan

/**
 * The person's last message in one session: what a plan has to answer.
 *
 * Only a message whose source says a person wrote it counts. The relay answers this
 * plugin delivers are agent messages, and so is the notice that carries the person's
 * decision, so neither can move the mandate they belong to.
 *
 * @param session - The session, when there is one.
 * @returns `{ id, seq, text }`, or `null`.
 */
function mandateOf(session) {
  if (session === undefined) return null
  let events = []
  try {
    events = session.snapshotEvents(0)
  } catch {
    return null
  }
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event.type !== 'user/message') continue
    if (event.data?.source?.kind !== 'user') continue
    return {
      id: typeof event.data.id === 'string' ? event.data.id : null,
      seq: Number.isSafeInteger(event.seq) ? event.seq : null,
      text: blocksToText(event.data.content),
    }
  }
  return null
}

/** One line per plan step, for a refusal that has to say what the plan holds. */
function stepSummary(plan) {
  return plan.steps
    .map((step) => `${step.n}: ${step.toName ?? shortId(step.to)} — ${step.ask}`)
    .join('\n')
}

/** One plan as the model and the panel read it. */
function planView(plan) {
  if (plan === null) return null
  return {
    planId: plan.planId,
    state: plan.state,
    request: plan.request,
    used: plan.used,
    budget: planBudget(plan),
    perStep: PLAN_PER_STEP,
    // Who authorized it: the panel, or the person's own word in the conversation.
    decidedBy: plan.decidedBy ?? null,
    steps: plan.steps.map((step) => ({
      n: step.n,
      peer: step.toName ?? shortId(step.to),
      ask: step.ask,
      relays: step.relays,
    })),
  }
}

/**
 * Whether one relay may run, and which plan step it serves.
 *
 * The gate exists because a coordinator with no plan and no check-in turns one
 * question into a research programme. The hub may not address anyone until the person
 * has approved a plan; every relay of an approved plan spends its budget; and one step
 * is worth two exchanges before the plan has to be amended — which needs the person's
 * approval again. The answer leg is not a delivery, so a member answering a hub request
 * is never gated, only an extra relay of its own.
 *
 * An approved plan is not revoked by the next thing the person says: it is bounded by
 * its own steps and budget, the person can close it from the panel, and a hub whose work
 * has changed files a new one. Revoking it on any later message used to take back the
 * approval the person had just given — which is how one workspace collected three plans
 * and ran none of them.
 *
 * @param deps - Relay state.
 * @param request - Workspace key, sender, target entry, and the named step.
 * @returns `{ step }` when the relay may run, or `{ error, detail }`.
 */
function planCheck(deps, request) {
  const { key, from, step } = request
  const hub = deps.hubOf(from)
  if (typeof hub !== 'string' || hub === '') return { step: null }
  const isHub = from === hub
  const plan = deps.store.plan(key)
  if (plan === null || plan.state === 'rejected' || plan.state === 'closed') {
    return isHub ? { error: 'plan-required' } : { step: null }
  }
  if (plan.state === 'proposed') {
    return isHub ? { error: 'plan-waiting-approval' } : { step: null }
  }
  const budget = planBudget(plan)
  if (plan.used >= budget) {
    return { error: 'plan-exhausted', detail: `${plan.used} of ${budget} relays spent` }
  }
  if (!isHub) return { step: null }
  if (!Number.isSafeInteger(step)) return { error: 'plan-step-missing', detail: stepSummary(plan) }
  const found = plan.steps.find((candidate) => candidate.n === step)
  if (found === undefined) return { error: 'plan-step-unknown', detail: stepSummary(plan) }
  if (found.relays >= PLAN_PER_STEP) {
    return { error: 'plan-step-spent', detail: `step ${step} used ${found.relays} of ${PLAN_PER_STEP}` }
  }
  return { step }
}

/** What the hub is told when the person decides on its plan. */
function planDecisionText(plan, decision) {
  const head = `[plan #${plan.planId} ${decision === 'approved' ? 'APPROVED' : decision === 'rejected' ? 'REFUSED' : 'CLOSED'} by the person]`
  const body = decision === 'approved'
    ? `Work inside these steps and name the step in every relay (step: <n>). Each step is worth ${PLAN_PER_STEP} relays and the plan ${planBudget(plan)} in total. When it is spent, report what you have and ask the person whether to go on: that is what a new plan is for.`
    : 'Nothing is delivered while no plan is approved. Report what you have in your own words and ask the person what they want next.'
  return [
    head,
    `The request it answers:\n${plan.request}`,
    stepSummary(plan),
    body,
  ].join('\n\n')
}

/**
 * Resolve one address inside the sender's workspace.
 *
 * @param ctx - Plugin context.
 * @param deps - Relay state.
 * @param from - Sending session id.
 * @param address - Peer name, or a session id.
 * @param allowForeign - Accept a raw live session id outside the workspace (probe only).
 * @returns The entry and workspace, or a typed refusal.
 */
async function resolveTarget(ctx, deps, from, address, allowForeign) {
  if (address === from) return { error: 'relay-self' }
  await deps.store.load()
  const own = await deps.nameOf(from)
  if (typeof address === 'string' && address.trim() !== '' && address.trim().toLowerCase() === own.toLowerCase()) {
    return { error: 'relay-self' }
  }
  const catalogue = await peerCatalogue(ctx, from, {
    hubSessionId: deps.hubOf(from),
    cache: deps.titles,
  })
  const resolved = resolvePeer(catalogue.entries, address)
  if (resolved.entry !== undefined) return { entry: resolved.entry, workspace: catalogue.workspace }
  if (allowForeign && typeof address === 'string' && /^session-[A-Za-z0-9._-]+$/.test(address)) {
    const session = safeSession(ctx, address)
    if (session !== undefined) {
      return {
        entry: { sessionId: address, name: shortId(address), title: null, live: true, hub: false },
        workspace: { id: null, title: null, path: null, sessionIds: [], via: 'probe' },
      }
    }
  }
  return { error: resolved.error, candidates: resolved.candidates, entries: catalogue.entries }
}

/** One live session object, or `undefined`. */
function safeSession(ctx, sessionId) {
  try {
    return ctx.sessions?.get?.(sessionId)
  } catch {
    return undefined
  }
}

/**
 * Record one relay the routing rule refused.
 *
 * The attempt belongs in the ledger, where the person reads it in the panel: a
 * refused relay must not interrupt anyone with a message about itself. The record is
 * written for the record, so a refused write is logged and dropped.
 *
 * @param ctx - Plugin context.
 * @param deps - Relay state.
 * @param attempt - Sending session, target entry, workspace key and task text.
 */
function noteRefused(ctx, deps, attempt) {
  const { key, from, entry, task, reason = 'not-through-hub' } = attempt
  const at = Date.now()
  const relayId = deps.nextRelayId()
  void deps.nameOf(from).then((fromName) => deps.store.appendRelay(key, {
    relayId,
    from,
    fromName,
    to: entry.sessionId,
    toName: entry.name,
    state: 'refused',
    reason,
    at,
    task: limit(task, 2_000),
  })).catch((error) => warn(ctx, `recording refused relay #${relayId} failed: ${message(error)}`, TAG))
}

// -------------------------------------------------------------- hub consent

/**
 * The last message a session received, whoever it came from.
 *
 * A session may relay on its own initiative only from a turn born from a direct user
 * message; a turn born from the hub's own message is the hub's initiative and passes
 * freely. Anything else — a missing record, another agent, a drained inbox entry with
 * no source — is treated like a person-started turn, so the gate fails closed.
 *
 * @param session - The sending session.
 * @param hub - The workspace hub's session id.
 * @returns `{ kind, key, text }`, or null when the session has no message at all.
 */
function lastTurnOf(session, hub) {
  if (session === undefined) return null
  let events = []
  try {
    events = session.snapshotEvents(0)
  } catch {
    return null
  }
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'user/message') continue
    const source = event.data?.source
    const kind = source?.kind === 'user'
      ? 'user'
      : source?.kind === 'agent-message' && source?.senderSessionId === hub ? 'hub' : 'other'
    const id = typeof event.data?.id === 'string' ? event.data.id : null
    const seq = Number.isSafeInteger(event.seq) ? event.seq : null
    return {
      kind,
      key: id !== null ? `id:${id}` : seq !== null ? `seq:${seq}` : null,
      text: blocksToText(event.data?.content),
    }
  }
  return null
}

/** Clamp the consent wait to the same bounds as the ask tools. */
function consentTimeoutMs(limits) {
  const declared = limits?.askTimeoutMs
  return Math.min(600_000, Math.max(5_000, Number.isFinite(declared) ? declared : 120_000))
}

/** Forget grants and pending questions that belong to earlier turns of one session. */
function forgetEarlierTurns(deps, from, keep) {
  const prefix = `${from}\u0000`
  for (const key of [...deps.hubGrants.keys()]) {
    if (key.startsWith(prefix) && key !== keep) deps.hubGrants.delete(key)
  }
  for (const [key, entry] of [...deps.hubConsentPending]) {
    if (!key.startsWith(prefix) || key === keep) continue
    // A card still on screen belongs to a turn the person has already left. Withdraw it:
    // a late Allow must not release either the old attempt or a later one.
    entry.cancel?.()
  }
}

/**
 * Put one consent card in the sender's own conversation and wait for its verdict.
 *
 * Never throws and never resolves to `allow` without the person choosing it: a missing
 * questions API or agent, a dismissal, a custom answer, an abort or a failed call all
 * read as `unavailable`. Only the allow label of the card's own language counts.
 *
 * @param ctx - Plugin context.
 * @param deps - Relay state.
 * @param input - Sender, hub, task text, execution context, cancellation signal and strings.
 * @returns `'allow'`, `'deny'` or `'unavailable'`.
 */
async function askHubConsent(ctx, deps, input) {
  const { from, hub, task, exec, signal, strings } = input
  const questions = optional(ctx, 'userQuestions')
  if (questions === undefined || typeof questions.ask !== 'function') return 'unavailable'
  const agent = exec?.agent ?? deps.agentOf(from)
  if (agent === undefined || agent === null) return 'unavailable'
  if (signal?.aborted === true) return 'unavailable'
  let fromName
  let hubName
  try {
    fromName = await deps.nameOf(from)
    hubName = await deps.nameOf(hub)
  } catch {
    fromName = shortId(from)
    hubName = shortId(hub)
  }
  if (signal?.aborted === true) return 'unavailable'
  const request = {
    questions: [
      {
        id: HUB_CONSENT_ID,
        header: strings.consentHeader,
        question: strings.consentQuestion(fromName, hubName),
        detail: `${limit(task, 2_000)}\n\n${strings.consentReason}`,
        options: [
          { label: strings.allow, description: strings.allowWhy },
          { label: strings.deny, description: strings.denyWhy },
        ],
      },
    ],
    agent,
    signal,
  }
  let answer
  try {
    answer = await questions.ask(request)
  } catch (error) {
    if (signal?.aborted !== true) {
      warn(ctx, `asking the person for consent to reach the hub failed: ${message(error)}`, TAG)
    }
    return 'unavailable'
  }
  if (signal?.aborted === true) return 'unavailable'
  let said
  try {
    said = answerOf(answer, HUB_CONSENT_ID)
  } catch {
    return 'unavailable'
  }
  if (said.selected === strings.allow) return 'allow'
  if (said.selected === strings.deny) return 'deny'
  return 'unavailable'
}

/**
 * The verdict for one member's attempt to reach the hub from a person-started turn.
 *
 * Synchronous until the shared question is registered: concurrent relays of the same
 * turn — ask_sessions fans out in one tick — find the pending entry and wait on the
 * same card. A grant belongs to that one turn: it is stored under the session and the
 * identity of its last message, and a new message makes a new question. The entry owns
 * the card's lifetime: its deadline, an abort from a caller and a superseding message
 * all withdraw the card, and none of them can turn a late Allow into a grant.
 *
 * @param ctx - Plugin context.
 * @param deps - Relay state.
 * @param input - Sender, hub, task text, turn record and execution context.
 * @returns `'allow'`, `'deny'` or `'unavailable'`.
 */
async function hubConsent(ctx, deps, input) {
  const { from, hub, task, turn, exec } = input
  const external = exec?.signal
  if (external?.aborted === true) return 'unavailable'
  const key = turn.key === null ? null : `${from}\u0000${turn.key}`
  forgetEarlierTurns(deps, from, key ?? '')
  if (key !== null && deps.hubGrants.has(key)) return 'allow'
  let entry = key === null ? undefined : deps.hubConsentPending.get(key)
  if (entry === undefined || entry.expired === true) {
    if (key !== null) deps.hubConsentPending.delete(key)
    const strings = cardStrings(cardLanguage({ texts: [turn.text ?? ''] }))
    const controller = new AbortController()
    let settleExpiry
    const expiry = new Promise((resolve) => { settleExpiry = resolve })
    entry = { expired: false, settled: false, timer: null, promise: null, cancel: null }
    const withdraw = () => {
      if (entry.expired || entry.settled) return
      entry.expired = true
      if (entry.timer !== null) {
        clearTimeout(entry.timer)
        entry.timer = null
      }
      if (key !== null && deps.hubConsentPending.get(key) === entry) deps.hubConsentPending.delete(key)
      try {
        controller.abort()
      } catch {
        // The verdict is already unavailable; a failing abort listener cannot open the gate.
      }
      settleExpiry('unavailable')
    }
    entry.cancel = withdraw
    const limits = deps.store.settings(deps.keyFor(from))
    entry.timer = setTimeout(withdraw, consentTimeoutMs(limits))
    if (key !== null) deps.hubConsentPending.set(key, entry)
    const question = askHubConsent(ctx, deps, { from, hub, task, exec, signal: controller.signal, strings })
      .catch((error) => {
        if (!entry.expired) warn(ctx, `hub consent failed: ${message(error)}`, TAG)
        return 'unavailable'
      })
    entry.promise = Promise.race([question, expiry]).then((verdict) => {
      if (entry.expired) return 'unavailable'
      if (key !== null && deps.hubConsentPending.get(key) !== entry) return 'unavailable'
      if (verdict === 'allow' && key !== null) deps.hubGrants.set(key, true)
      return verdict === 'allow' || verdict === 'deny' ? verdict : 'unavailable'
    }).finally(() => {
      entry.settled = true
      if (entry.timer !== null) {
        clearTimeout(entry.timer)
        entry.timer = null
      }
      if (key !== null && deps.hubConsentPending.get(key) === entry) deps.hubConsentPending.delete(key)
    })
  }
  const onAbort = () => entry.cancel()
  const watched = external !== undefined && typeof external.addEventListener === 'function'
  if (watched) external.addEventListener('abort', onAbort, { once: true })
  try {
    const verdict = await entry.promise
    return verdict === 'allow' || verdict === 'deny' ? verdict : 'unavailable'
  } finally {
    if (watched) external.removeEventListener('abort', onAbort)
  }
}

/**
 * Hand one task to a sibling session and arm the return leg.
 *
 * @param ctx - Plugin context.
 * @param deps - Relay state.
 * @param request - Sender, target address, task text, and probe options.
 * @returns What the delivery committed, or a typed refusal.
 */
export async function deliverRelay(ctx, deps, request) {
  const { from, task } = request
  const outcome = await resolveTarget(ctx, deps, from, request.to, request.allowForeign === true)
  if (outcome.error !== undefined) {
    return { resolved: false, reason: outcome.error, candidates: outcome.candidates, entries: outcome.entries }
  }
  const entry = outcome.entry
  const session = safeSession(ctx, entry.sessionId)
  if (session !== undefined && session.header?.origin === 'subagent') {
    return { resolved: false, reason: 'peer-subagent' }
  }
  // A dormant target is not a refusal: `resolveAgent` below resumes the Session,
  // which is the whole point of delegating. `live` only reports how the session was
  // found, so the answer can say the target had to be started.
  const live = isLive(ctx, entry.sessionId)
  const key = deps.keyFor(from)
  const limits = deps.store.settings(key)
  // Work is routed through the hub. With the routing closed — the default — a relay
  // must touch the hub at one end: the hub addresses anyone, a session addresses the
  // hub, and a session-to-session relay is refused. The answer leg is not a delivery,
  // so replies keep flowing in both directions.
  if (limits.hubOnly === true) {
    const hub = deps.hubOf(from)
    if (typeof hub === 'string' && hub !== '' && from !== hub && entry.sessionId !== hub) {
      noteRefused(ctx, deps, { key, from, entry, task })
      return { resolved: false, reason: 'not-through-hub', hub }
    }
  }
  // Consent before reach: a member whose current turn was born from a direct user message
  // asks that person, on a card in its own conversation, before anything reaches the hub.
  // This is consent and not a level of initiative, so it applies in every mode. A turn
  // born from the hub's own message is the hub's initiative and passes freely; an allow
  // answer unlocks strict for this turn only, and is never reused by the next message.
  let consented = false
  let initiatedByHub = false
  {
    const hub = deps.hubOf(from)
    if (typeof hub === 'string' && hub !== '' && from !== hub) {
      const turn = lastTurnOf(safeSession(ctx, from), hub)
      if (turn?.kind === 'hub') {
        consented = true
        initiatedByHub = true
      } else {
        const consent = await hubConsent(ctx, deps, {
          from,
          hub,
          task,
          turn: turn ?? { kind: 'other', key: null, text: '' },
          exec: request.exec,
        })
        if (consent !== 'allow') {
          const reason = consent === 'deny' ? 'hub-consent-denied' : 'hub-consent-unavailable'
          // Nothing left this session, so there is nothing to record as a refused relay:
          // no id, no ledger entry, no task text, no plan step and no in-flight slot.
          return { resolved: false, reason, hub }
        }
        consented = true
      }
    }
  }
  // What the person set as the level of initiative. At the strict level — the default — a
  // member answers and reports; it does not start anything. Its closing message is the
  // answer, and that leg is not a delivery, so nothing it needs to say is blocked by this.
  if (limits.obedience === 'strict' && !initiatedByHub) {
    if (typeof hub === 'string' && hub !== '' && from !== hub) {
      noteRefused(ctx, deps, { key, from, entry, task, reason: 'obey-hub' })
      return { resolved: false, reason: 'obey-hub', hub }
    }
  }
  // Work is planned. With the gate on, the hub may not ask anyone anything until the
  // person has approved the plan; the check is here, before the target is resolved, so
  // a refused relay never wakes a session.
  let planStep = null
  if (limits.planGate === true) {
    const planned = planCheck(deps, { key, from, entry, step: request.step })
    if (planned.error !== undefined) {
      noteRefused(ctx, deps, { key, from, entry, task, reason: planned.error })
      return {
        resolved: false,
        reason: planned.error,
        ...(planned.detail === undefined ? {} : { detail: planned.detail }),
      }
    }
    planStep = planned.step
  }
  const guard = chainFor(deps, from, entry.sessionId, limits.maxHops)
  if (guard.error !== undefined) return { resolved: false, reason: guard.error, chain: guard.chain, hops: guard.hops }
  const controller = optional(ctx, 'sessionController')
  if (controller === undefined || typeof controller.resolveAgent !== 'function') {
    return { resolved: false, reason: 'no-session-controller', wasLive: live }
  }
  let found
  try {
    found = await controller.resolveAgent(entry.sessionId)
  } catch (error) {
    return { resolved: false, reason: 'resolve-threw', detail: message(error) }
  }
  if (found?.error !== undefined) {
    return {
      resolved: false,
      reason: 'resolve-refused',
      code: found.error?.code ?? null,
      detail: found.error?.message ?? String(found.error),
    }
  }
  const target = found?.agent
  if (target === undefined || typeof target.followup !== 'function') {
    return { resolved: false, reason: 'no-agent' }
  }

  const fromName = await deps.nameOf(from)
  const evidence = request.attachChanges === true ? ownChangesText(ctx, safeSession(ctx, from)) : null
  // The in-flight guard and the registration below are synchronous, with no await
  // between them. The driver dispatches concurrency-safe tools together, so two
  // deliveries started in the same step must not both take the last slot.
  if (countInFlight(deps, key) >= limits.maxInFlight) {
    return { resolved: false, reason: 'relay-limit', detail: 'too many relays are already in flight in this workspace' }
  }
  // The spend is synchronous with the reservation, like the reservation itself: two
  // relays dispatched in one step cannot both take the last slot of a plan step.
  deps.store.spendPlan(key, planStep)
  const relayId = deps.nextRelayId()
  const body = [
    taskEnvelope({ relayId, fromName, toName: entry.name, chain: guard.chain, hops: guard.hops }),
    evidence === null ? null : `Changed files in the last recorded turn of "${fromName}":\n${evidence}`,
    limit(task),
    taskClosing(fromName),
  ].filter((part) => part !== null).join('\n\n')

  const pending = {
    relayId,
    from,
    to: entry.sessionId,
    toName: entry.name,
    fromName,
    key,
    chain: guard.chain,
    hops: guard.hops,
    messageId: null,
    insertedSeq: null,
    // The turn the target actually read this request in, once its identity shows up
    // in the log: everything about progress and the answer is anchored on it.
    claimedTurn: null,
    claimedSeq: null,
    ourTurn: null,
    // `arming` until the log position of the request is known. The tracker ignores
    // anything that is not `waiting`, so no event of the target's session can settle
    // this relay before it is able to say which turn claimed it.
    state: 'arming',
    startedAt: Date.now(),
    settlement: deferred(),
  }
  // Registering the relay IS the reservation: the workspace counts one more relay
  // in flight from here, before the target has been handed the message at all.
  deps.pending.set(relayId, pending)
  let built
  try {
    built = await buildRelayMessage(from, body)
  } catch (error) {
    deps.pending.delete(relayId)
    return { resolved: false, reason: 'factory-threw', detail: message(error) }
  }
  pending.messageId = built.message.id
  try {
    target.followup(built.message)
  } catch (error) {
    deps.pending.delete(relayId)
    return { resolved: false, reason: 'followup-threw', detail: message(error) }
  }

  pending.insertedSeq = findInsertion(target.session, built.message.id)
  pending.state = 'waiting'
  // A session may be the target of more than one relay at once; keep the deepest
  // chain so an onward request cannot continue a shorter one than it really is.
  const existing = deps.inbound.get(entry.sessionId)
  if (existing === undefined || guard.hops >= existing.hops) {
    deps.inbound.set(entry.sessionId, { relayId, chain: guard.chain, hops: guard.hops, from })
  }
  // The ledger is written for the record, not to hold up the delivery: a failed
  // write must not turn a delivered request into a failed tool call.
  void deps.store.appendRelay(key, {
    relayId,
    from,
    fromName,
    to: entry.sessionId,
    toName: entry.name,
    state: 'waiting',
    at: pending.startedAt,
    task: limit(task, 2_000),
    messageId: built.message.id,
    insertedSeq: pending.insertedSeq,
    chain: guard.chain,
    hops: guard.hops,
  }).catch((error) => warn(ctx, `recording relay #${relayId} failed: ${message(error)}`, TAG))

  return {
    resolved: true,
    delivered: true,
    relayId,
    target: entry.sessionId,
    targetName: entry.name,
    chain: guard.chain,
    hops: guard.hops,
    messageId: built.message.id,
    factoryMode: built.factoryMode,
    insertedSeq: pending.insertedSeq,
    targetStatus: target.status ?? null,
    woken: live !== true,
    evidenceAttached: evidence !== null,
    ...readBack(target, built.message.id),
    session: pending.settlement.promise,
  }
}

/**
 * Look for the delivered message in the target's own durable log.
 *
 * The inbox splice is committed synchronously, so the attribution is provable
 * before the target's model produces a single token.
 *
 * @param agent - Target agent.
 * @param messageId - Identity of the delivered message.
 * @returns Whether the splice and the relay attribution are both present.
 */
function readBack(agent, messageId) {
  const result = { seq: null, tail: [], spliceFound: false, attributionFound: false }
  try {
    const session = agent.session
    result.seq = session.seq ?? null
    const events = session.snapshotEvents(0)
    result.tail = events.slice(-6).map((event) => ({ type: event.type, seq: event.seq }))
    for (const event of events.slice(-12)) {
      if (event.type !== 'agent/inbox/spliced') continue
      const text = JSON.stringify(event.data)
      if (!text.includes(messageId)) continue
      result.spliceFound = true
      if (text.includes('"kind":"agent-message"') && text.includes('"form":"relay"')) {
        result.attributionFound = true
      }
    }
  } catch (error) {
    result.error = message(error)
  }
  return result
}

/**
 * Settle one pending relay: deliver the recipient's closing text back.
 *
 * @param ctx - Plugin context.
 * @param deps - Relay state.
 * @param pending - The relay that finished.
 * @returns The settlement record.
 */
async function settleRelay(ctx, deps, pending) {
  const target = safeSession(ctx, pending.to)
  const answer = target === undefined ? null : answerFrom(target, pending)
  const text = answer?.text ?? ''
  const turn = answer?.turn ?? pending.ourTurn ?? null
  pending.state = 'answered'
  pending.answeredAt = Date.now()
  deps.release(pending.to)
  const record = { relayId: pending.relayId, from: pending.from, to: pending.to, turn, text, delivered: false }
  const senderAgent = deps.agentOf(pending.from)
  const fromName = await deps.nameOf(pending.to)
  const body = answerEnvelope({
    relayId: pending.relayId,
    fromName,
    toName: pending.fromName,
    turn: turn ?? '?',
    text: limit(text, 8_000),
  })
  if (senderAgent === undefined || typeof senderAgent.followup !== 'function') {
    record.reason = 'sender-not-live'
  } else {
    const built = await buildRelayMessage(pending.to, body)
    try {
      senderAgent.followup(built.message)
      record.delivered = true
      record.messageId = built.message.id
    } catch (error) {
      record.reason = 'followup-threw'
      record.detail = message(error)
    }
  }
  pending.record = record
  if (typeof pending.key === 'string') {
    void deps.store.updateRelay(pending.key, pending.relayId, {
      state: 'answered',
      turn: turn ?? null,
      text: limit(text, 8_000),
      delivered: record.delivered === true,
      reason: record.reason ?? null,
      at: Date.now(),
    }).catch((error) => warn(ctx, `updating relay #${pending.relayId} failed: ${message(error)}`, TAG))
  }
  pending.settlement.resolve(record)
  deps.pending.delete(pending.relayId)
  return record
}

// ------------------------------------------------------------------- tools

/** One JSON-schema output definition that renders its value as JSON text. */
function jsonOutput(schema) {
  return {
    schema: { type: 'object', properties: schema, additionalProperties: true },
    render: (_args, value) => [{
      type: 'text',
      text: typeof value === 'string' ? value : JSON.stringify(value, null, 2),
    }],
  }
}

/** The failure a tool returns for a typed refusal, without throwing. */
function refusal(outcome) {
  return {
    ok: false,
    error: outcome.reason,
    ...(outcome.candidates === undefined || outcome.candidates.length === 0
      ? {}
      : { candidates: outcome.candidates.map(describePeer) }),
    ...(outcome.detail === undefined ? {} : { detail: outcome.detail }),
    ...(outcome.entries === undefined ? {} : { available: outcome.entries.map(describePeer) }),
    hint: refusalHint(outcome.reason),
  }
}

/** What the model should do about one refusal. */
function refusalHint(reason) {
  switch (reason) {
    case 'plan-required':
      return 'This workspace runs on a plan the person approves: file it with relay_plan — their request quoted as they wrote it, then one step per session you mean to ask — and ask them in chat. No relay of yours is delivered before they authorize it.'
    case 'plan-waiting-approval':
      return 'The plan is filed and the person has not authorized it yet. Ask them in chat; when they say go, record it with relay_plan action "approve". They can also decide in the relay panel — the workspace row\'s context menu, "Maestro: relay between sessions…" — so name that path if you offer it. Do not send anything else before that.'
    case 'plan-no-answer':
      return 'The person has not said anything since you filed this plan, so there is nothing to record: ask them first. Action "approve" needs their own message after the plan was filed.'
    case 'plan-missing':
      return 'This workspace has no plan in force: file one with relay_plan first.'
    case 'plan-exhausted':
      return 'The plan budget is spent. Report to the person what you have and ask whether to go on; to continue, file a new plan and have them approve it. Close the plan (action "close") when the work is done: that is when the person is shown every decision you took alone.'
    case 'decision-question-missing':
      return 'Every decision needs the question it answers, in one line.'
    case 'decision-chosen-missing':
      return 'Name the option you took — or, for a structural decision, the one you recommend.'
    case 'decision-weight-unknown':
      return 'weight must be "light" (yours to take) or "structural" (the person decides).'
    case 'decision-unanswered':
      return 'The person did not answer, so nothing is decided: ask them in chat before building anything on this choice.'
    case 'plan-step-missing':
      return 'Name the step of the approved plan this relay serves: pass step: <n>.'
    case 'plan-step-unknown':
      return 'That is not a step of the approved plan. Use one of the steps it lists, or file a new plan if the work has changed.'
    case 'plan-step-spent':
      return 'That step has used its exchanges. Report its result, or file a new plan for more.'
    case 'plan-not-hub':
      return 'Only the hub of the workspace files the plan. If you need something, put it in your closing message: that answer goes back to the hub by itself.'
    case 'plan-no-hub':
      return 'This workspace has no hub yet, so there is nobody to plan for. The person designates the hub in the relay panel.'
    case 'plan-request-missing':
      return "Quote the person's request as they wrote it; the plan is approved against that text, so it has to be theirs and not a summary."
    case 'plan-steps-missing':
      return 'List at least one step: which session you will ask, and what for.'
    case 'plan-too-many-steps':
      return 'A plan carries at most 12 steps. Split the work: finish what the first plan covers, report, then plan the rest with the person.'
    case 'peer-unknown':
      return 'Call workspace_peers and use one of the names it lists.'
    case 'peer-ambiguous':
      return 'Several sessions match that name. Ask the person which one, or use the exact sessionId.'
    case 'changes-not-loaded':
      return 'That session is not loaded, and reading it would start it. Send it a task with tell_session or ask_session to start it, or report to the person.'
    case 'resolve-refused':
      return 'The Harness refused to start that session. Report the code and the message to the person.'
    case 'peer-subagent':
      return 'A subagent session is not addressable by the relay.'
    case 'relay-self':
      return 'A session cannot relay to itself.'
    case 'relay-cycle':
      return 'This chain already crossed that session. Report the situation to the person instead of forwarding again.'
    case 'relay-limit':
      return 'The relay limit for this workspace is reached. Wait for an answer before asking again.'
    case 'not-through-hub':
      return 'This workspace routes work through its hub: address the hub and ask it to pass the request on to that session.'
    case 'hub-consent-denied':
      return 'The person said no to this request reaching the hub. Nothing is sent: do not retry the relay, answer the person in this chat with what you have.'
    case 'hub-consent-unavailable':
      return 'The person could not be asked on the card, so nothing was sent. Ask them in this chat whether they agree to contact the hub; only if their next message agrees may you relay again.'
    case 'obey-hub':
      return 'This workspace asks siblings to follow the hub and take no initiative of their own: do what you were asked, and put anything else — a doubt, a blocker, a choice — in your closing message, which reaches the hub by itself.'
    case 'obey-hub-plan':
      return 'The plan belongs to the hub. Report what you found to the hub in your closing message instead of filing or deciding anything yourself.'
    default:
      return 'Report the failure to the person; do not retry blindly.'
  }
}

/**
 * Build the relay tools, the batch fan-out included.
 *
 * @param ctx - Plugin context.
 * @param deps - Relay state.
 * @returns Tool definitions, keyed by the names in {@link TOOLS}.
 */
function toolDefinitions(ctx, deps) {
  const senderOf = (exec) => exec?.agent?.id ?? null

  const definitions = [
    {
      name: TOOLS.peers,
      description: 'List the other sessions of this workspace by title and whether they are open. Read-only: it wakes nobody.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: jsonOutput({ workspace: { type: 'object' }, peers: { type: 'array' } }),
      async execute(_args, exec) {
        const from = senderOf(exec)
        if (from === null) throw new Error('workspace_peers needs a calling session')
        await deps.store.load()
        const catalogue = await peerCatalogue(ctx, from, {
          hubSessionId: deps.hubOf(from),
          cache: deps.titles,
        })
        if (catalogue.workspace === null) {
          return { ok: true, workspace: null, peers: [], note: 'This session belongs to no workspace, so it has no peers.' }
        }
        return {
          ok: true,
          workspace: {
            id: catalogue.workspace.id,
            title: catalogue.workspace.title,
            path: catalogue.workspace.path,
            via: catalogue.workspace.via,
          },
          peers: catalogue.entries.map(describePeer),
          note: catalogue.entries.length === 0
            ? 'No sibling session is accounted in this workspace yet.'
            : 'Ask one of these by name. Sending to a session that is not open starts it.',
        }
      },
    },
    {
      name: TOOLS.tell,
      description: 'Hand a task to another session of this workspace and return immediately. The session is woken and works on its own; its closing message is delivered back to you as a new message when it finishes. Use this for anything that takes more than a moment. To hand independent tasks to several siblings at once, issue one call per sibling in the same step: the deliveries run in parallel and each answer arrives on its own. When you are a member session answering a direct message from the person and your task would reach the hub, the person is first asked on a card in this conversation; the call waits for their answer and nothing is sent if they deny or cannot be asked.',
      parameters: {
        type: 'object',
        properties: {
          peer: { type: 'string', description: 'Name of the target session as workspace_peers lists it, or its exact sessionId.' },
          task: { type: 'string', description: 'What the target must do. Be specific; it cannot see this conversation.' },
          attach_changes: { type: 'boolean', description: 'Attach the changed files of your last recorded turn as evidence.' },
          step: { type: 'integer', description: 'The plan step this relay serves. Required when the workspace runs on an approved plan (relay_plan).' },
        },
        required: ['peer', 'task'],
        additionalProperties: false,
      },
      output: jsonOutput({
        ok: { type: 'boolean' },
        relayId: { type: 'number' },
        target: { type: 'string' },
        targetName: { type: 'string' },
        woken: { type: 'boolean' },
        error: { type: 'string' },
        hint: { type: 'string' },
      }),
      async execute(args, exec) {
        const from = senderOf(exec)
        if (from === null) throw new Error('tell_session needs a calling session')
        const outcome = await deliverRelay(ctx, deps, {
          from,
          to: args?.peer,
          task: args?.task,
          attachChanges: args?.attach_changes === true,
          step: args?.step,
          exec,
        })
        if (outcome.delivered !== true) return refusal(outcome)
        return {
          ok: true,
          relayId: outcome.relayId,
          target: outcome.target,
          targetName: outcome.targetName,
          targetStatus: outcome.targetStatus,
          woken: outcome.woken === true,
          hop: outcome.hops,
          chain: outcome.chain,
          evidenceAttached: outcome.evidenceAttached,
          note: outcome.woken === true
            ? 'Delivered. That session was not open, so it has been started. Its answer will arrive as a new message; do not wait in this turn. Finish your own work and stop.'
            : 'Delivered. Its answer will arrive as a new message; do not wait in this turn. Finish your own work and stop.',
        }
      },
    },
    {
      name: TOOLS.ask,
      description: 'Ask another session of this workspace and wait for its closing message within the timeout. Use it only when your next step truly needs the answer; for longer work use tell_session, which returns at once. For several siblings gathered into one report, use ask_sessions instead. When you are a member session answering a direct message from the person and your question would reach the hub, the person is first asked on a card in this conversation; the call waits for their answer and nothing is sent if they deny or cannot be asked.',
      parameters: {
        type: 'object',
        properties: {
          peer: { type: 'string', description: 'Name of the target session as workspace_peers lists it, or its exact sessionId.' },
          task: { type: 'string', description: 'The question or task. Be specific; the target cannot see this conversation.' },
          timeout_seconds: { type: 'integer', description: 'How long to wait, 5 to 600 seconds. Default 120.' },
          attach_changes: { type: 'boolean', description: 'Attach the changed files of your last recorded turn as evidence.' },
          step: { type: 'integer', description: 'The plan step this relay serves. Required when the workspace runs on an approved plan (relay_plan).' },
        },
        required: ['peer', 'task'],
        additionalProperties: false,
      },
      output: jsonOutput({
        ok: { type: 'boolean' },
        status: { type: 'string' },
        answer: { type: 'string' },
        error: { type: 'string' },
        hint: { type: 'string' },
      }),
      async execute(args, exec) {
        const from = senderOf(exec)
        if (from === null) throw new Error('ask_session needs a calling session')
        const outcome = await deliverRelay(ctx, deps, {
          from,
          to: args?.peer,
          task: args?.task,
          attachChanges: args?.attach_changes === true,
          step: args?.step,
          exec,
        })
        if (outcome.delivered !== true) return refusal(outcome)
        const seconds = Number.isSafeInteger(args?.timeout_seconds) ? args.timeout_seconds : null
        const limits = deps.store.settings(deps.keyFor(from))
        const timeoutMs = Math.min(600_000, Math.max(5_000, seconds === null ? limits.askTimeoutMs : seconds * 1000))
        let timer = null
        const expiry = new Promise((resolve) => {
          timer = setTimeout(() => resolve({ timeout: true }), timeoutMs)
        })
        let result
        try {
          result = await Promise.race([outcome.session, expiry])
        } finally {
          // The wait is bounded on purpose; a retained timer would keep the whole
          // agent process alive after the answer arrived.
          if (timer !== null) clearTimeout(timer)
        }
        if (result?.timeout === true) {
          return {
            ok: true,
            status: 'pending',
            relayId: outcome.relayId,
            target: outcome.targetName,
            woken: outcome.woken === true,
            note: `Still working after ${Math.round(timeoutMs / 1000)}s. Its answer will arrive later as a new message; do not wait here.`,
          }
        }
        return {
          ok: true,
          status: 'answered',
          relayId: outcome.relayId,
          target: outcome.targetName,
          woken: outcome.woken === true,
          answer: result?.text ?? '',
          returnedToSender: result?.delivered === true,
        }
      },
    },
    {
      name: TOOLS.askMany,
      description: 'Ask several sessions of this workspace at once and wait for their answers. One call fans out in parallel and returns one entry per session, so it is how you gather from every sibling before writing a single report. Use tell_session instead when you can report each answer as it arrives. When you are a member session answering a direct message from the person and the set would reach the hub, the person is first asked once on a card in this conversation for the whole set; the call waits for their answer, and a deny sends nothing at all.',
      parameters: {
        type: 'object',
        properties: {
          requests: {
            type: 'array',
            description: `One entry per session, at most ${MAX_FANOUT}. Each carries its own target and task, and they are delivered together.`,
            items: {
              type: 'object',
              properties: {
                peer: { type: 'string', description: 'Name of the target session as workspace_peers lists it, or its exact sessionId.' },
                task: { type: 'string', description: 'What that target must do. Be specific; it cannot see this conversation.' },
                attach_changes: { type: 'boolean', description: 'Attach the changed files of your last recorded turn as evidence for that target.' },
                step: { type: 'integer', description: 'The plan step this entry serves. Required when the workspace runs on an approved plan.' },
              },
              required: ['peer', 'task'],
              additionalProperties: false,
            },
          },
          timeout_seconds: { type: 'integer', description: 'How long to wait for the whole set, 5 to 600 seconds. Default 120. A session still working at expiry is reported as pending and answers later as a new message.' },
        },
        required: ['requests'],
        additionalProperties: false,
      },
      output: jsonOutput({
        ok: { type: 'boolean' },
        answered: { type: 'number' },
        pending: { type: 'number' },
        refused: { type: 'number' },
        results: { type: 'array' },
        note: { type: 'string' },
      }),
      async execute(args, exec) {
        const from = senderOf(exec)
        if (from === null) throw new Error('ask_sessions needs a calling session')
        const requests = Array.isArray(args?.requests) ? args.requests : []
        if (requests.length === 0) {
          return { ok: false, error: 'no-requests', results: [], hint: 'Name at least one session, with the task it must do.' }
        }
        if (requests.length > MAX_FANOUT) {
          return { ok: false, error: 'too-many-requests', results: [], hint: `Ask at most ${MAX_FANOUT} sessions in one call; send the rest in a second call.` }
        }
        const malformed = requests.findIndex((request) => (
          typeof request?.peer !== 'string' || request.peer.trim() === ''
          || typeof request?.task !== 'string' || request.task.trim() === ''
        ))
        if (malformed >= 0) {
          return { ok: false, error: 'bad-request', results: [], hint: `requests[${malformed}] needs a "peer" and a "task" string.` }
        }
        const seconds = Number.isSafeInteger(args?.timeout_seconds) ? args.timeout_seconds : null
        const limits = deps.store.settings(deps.keyFor(from))
        const timeoutMs = Math.min(600_000, Math.max(5_000, seconds === null ? limits.askTimeoutMs : seconds * 1000))
        // Fan out first, await afterwards: every delivery is dispatched before any
        // of them is waited on, and the workspace's in-flight guard is taken inside
        // `deliverRelay` synchronously, so the burst cannot overrun it.
        const deliveries = await Promise.all(requests.map((request) => deliverRelay(ctx, deps, {
          from,
          to: request.peer,
          task: request.task,
          attachChanges: request.attach_changes === true,
          step: request.step,
          exec,
        })))
        let timer = null
        const expiry = new Promise((resolve) => {
          timer = setTimeout(() => resolve({ timeout: true }), timeoutMs)
        })
        let settled
        try {
          // One deadline covers the whole set; a session that answers late is left
          // to the return leg, which delivers its answer as a new message.
          settled = await Promise.all(deliveries.map((outcome) => (
            outcome.delivered === true ? Promise.race([outcome.session, expiry]) : null
          )))
        } finally {
          if (timer !== null) clearTimeout(timer)
        }
        const results = []
        deliveries.forEach((outcome, index) => {
          const request = requests[index]
          if (outcome.delivered !== true) {
            const failed = refusal(outcome)
            results.push({
              peer: request.peer,
              status: 'refused',
              error: failed.error,
              detail: failed.detail ?? null,
              hint: failed.hint,
              ...(failed.candidates === undefined ? {} : { candidates: failed.candidates }),
              ...(failed.available === undefined ? {} : { available: failed.available }),
            })
            return
          }
          const answer = settled[index]
          if (answer?.timeout === true) {
            results.push({
              peer: request.peer,
              target: outcome.targetName,
              relayId: outcome.relayId,
              status: 'pending',
              woken: outcome.woken === true,
              note: `Still working after ${Math.round(timeoutMs / 1000)}s. Its answer will arrive later as a new message.`,
            })
            return
          }
          results.push({
            peer: request.peer,
            target: outcome.targetName,
            relayId: outcome.relayId,
            status: 'answered',
            woken: outcome.woken === true,
            answer: answer?.text ?? '',
            returnedToSender: answer?.delivered === true,
          })
        })
        const answered = results.filter((result) => result.status === 'answered').length
        const pending = results.filter((result) => result.status === 'pending').length
        const refused = results.filter((result) => result.status === 'refused').length
        return {
          ok: answered + pending > 0,
          answered,
          pending,
          refused,
          results,
          note: answered + pending === 0
            ? 'Nothing was delivered; each entry above says why. Report the failures to the person.'
            : pending > 0
              ? 'Report what you have and say which sessions are still working; their answers arrive later as new messages.'
              : 'Every session answered. Write the report from these answers.',
        }
      },
    },
    {
      name: TOOLS.changes,
      description: 'Read what another session of this workspace that is already open changed in its last completed turns. It never starts a session: use tell_session or ask_session for that.',
      parameters: {
        type: 'object',
        properties: {
          peer: { type: 'string', description: 'Name of the target session as workspace_peers lists it, or its exact sessionId.' },
          turns: { type: 'integer', description: 'How many completed turns to describe, 1 to 10. Default 1.' },
        },
        required: ['peer'],
        additionalProperties: false,
      },
      output: jsonOutput({ ok: { type: 'boolean' }, turns: { type: 'array' }, error: { type: 'string' }, hint: { type: 'string' } }),
      async execute(args, exec) {
        const from = senderOf(exec)
        if (from === null) throw new Error('peer_changes needs a calling session')
        const resolved = await resolveTarget(ctx, deps, from, args?.peer, false)
        if (resolved.error !== undefined) return refusal(resolved)
        const entry = resolved.entry
        if (!isLive(ctx, entry.sessionId)) return refusal({ reason: 'changes-not-loaded' })
        const session = safeSession(ctx, entry.sessionId)
        if (session === undefined) return refusal({ reason: 'changes-not-loaded' })
        const wanted = Number.isSafeInteger(args?.turns) ? Math.min(10, Math.max(1, args.turns)) : 1
        const changes = optional(ctx, 'workspaceChanges')
        const summaries = []
        try {
          const events = session.snapshotEvents(0)
          for (let index = events.length - 1; index >= 0 && summaries.length < wanted; index -= 1) {
            const event = events[index]
            if (event.type !== 'turn/end') continue
            let summary = null
            if (changes !== undefined && typeof changes.summary === 'function') {
              for (let back = index; back >= 0; back -= 1) {
                if (events[back].type !== 'workspace/changes') continue
                try {
                  summary = changes.summary(session.id, events[back].seq) ?? null
                } catch {
                  summary = null
                }
                break
              }
            }
            summaries.push({
              turn: event.data?.turn ?? null,
              endedAt: event.time ?? null,
              changes: summary === null
                ? null
                : {
                  total: summary.total,
                  added: summary.added,
                  deleted: summary.deleted,
                  cwd: summary.cwd,
                  files: (summary.files ?? []).slice(0, MAX_CHANGE_FILES).map((file) => file?.display ?? file?.path ?? '?'),
                },
            })
          }
        } catch (error) {
          return refusal({ reason: 'log-unreadable', detail: message(error) })
        }
        return {
          ok: true,
          peer: describePeer(entry),
          turns: summaries,
          note: changes === undefined
            ? 'The change recorder is not mounted in this composition, so only turn boundaries are reported.'
            : 'A turn with no recorded change summary changed no file the recorder observed.',
        }
      },
    },
    {
      name: TOOLS.plan,
      description: 'File the plan this workspace will follow, read the state of the one in force, record the authorization the person gave you in the conversation, or close a plan. Nothing the hub sends is delivered before the person authorizes it — in the conversation or from the relay panel. One plan step is worth two relays, and the plan as many as its steps allow.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['file', 'status', 'approve', 'close'], description: 'file (default) writes or replaces the plan; status reads the plan in force; approve records the authorization the person gave you in the conversation; close stops the plan in force.' },
          request: { type: 'string', description: "The person's request, quoted as they wrote it. The plan is approved against this text." },
          steps: {
            type: 'array',
            description: `What you will ask, in order, at most ${MAX_PLAN_STEPS} steps.`,
            items: {
              type: 'object',
              properties: {
                peer: { type: 'string', description: 'Session the step asks, by name or exact sessionId.' },
                ask: { type: 'string', description: 'What that step asks for, in one or two sentences.' },
              },
              required: ['peer', 'ask'],
              additionalProperties: false,
            },
          },
          language: { type: 'string', description: "The language the person writes in, as an ISO 639-1 tag such as 'it'. The plugin writes its own card text in it, now and for the decisions of this plan; leave it out and the language is read from the request you quote." },
        },
        required: [],
        additionalProperties: false,
      },
      output: jsonOutput({
        ok: { type: 'boolean' },
        planId: { type: 'number' },
        state: { type: 'string' },
        error: { type: 'string' },
        hint: { type: 'string' },
      }),
      async execute(args, exec) {
        const from = senderOf(exec)
        if (from === null) throw new Error('relay_plan needs a calling session')
        const key = deps.keyFor(from)
        const hub = deps.hubOf(from)
        const current = deps.store.plan(key)
        // The plan belongs to the hub. At the strict level a member reports what it found;
        // it neither files nor closes a plan, and the hub is one message away.
        if (deps.store.settings(key).obedience === 'strict' && typeof hub === 'string' && hub !== '' && from !== hub) {
          return refusal({ reason: 'obey-hub-plan' })
        }
        const action = args?.action
        if (action === 'status' || (action === undefined && args?.request === undefined && args?.steps === undefined)) {
          return {
            ok: true,
            plan: planView(current),
            hub,
            note: current === null
              ? 'No plan is in force in this workspace. Nothing of yours is delivered until the person approves one.'
              : current.state === 'proposed'
                ? 'Filed and waiting: ask the person in chat what they want, then record their go-ahead with action "approve". They can also approve it in the relay panel.'
                : current.state === 'approved'
                  ? `In force. Name the step in every relay, and report when the ${planBudget(current)} relays are spent.`
                  : `A ${current.state} plan authorizes nothing: file a new one when work is needed.`,
          }
        }
        if (typeof hub !== 'string' || hub === '') return refusal({ reason: 'plan-no-hub' })
        if (from !== hub) return refusal({ reason: 'plan-not-hub' })
        if (action === 'close') {
          if (current === null) return refusal({ reason: 'plan-missing' })
          const closed = await deps.store.updatePlan(key, { state: 'closed', decidedAt: Date.now(), decidedBy: 'hub' })
          // Closing the plan is the end of the work, so it is where the person is shown
          // everything that was decided for them along the way.
          const review = await reviewDecisionsWithPerson(ctx, deps, key, from, exec)
          return {
            ok: true,
            planId: closed.planId,
            state: closed.state,
            reviewed: review.reviewed,
            note: `Closed. Nothing of yours is delivered until the person approves a new plan. ${review.note}`,
          }
        }
        if (action === 'approve') {
          if (current === null) return refusal({ reason: 'plan-missing' })
          if (current.state === 'approved') {
            return { ok: true, planId: current.planId, state: 'approved', note: 'Already approved: work inside its steps.' }
          }
          if (current.state !== 'proposed') return refusal({ reason: 'plan-required' })
          // The person authorizes in the conversation, and the plugin checks the one
          // thing it can: that they really spoke after this plan was filed. A relay can
          // never be that message — the source says a person wrote it.
          const mandate = mandateOf(safeSession(ctx, from))
          if (mandate === null || mandate.id === null || current.mandateId === mandate.id) {
            return refusal({ reason: 'plan-no-answer' })
          }
          const approved = await deps.store.updatePlan(key, {
            state: 'approved',
            decidedAt: Date.now(),
            decidedBy: 'chat',
            decidedFrom: mandate.id,
          })
          return {
            ok: true,
            planId: approved.planId,
            state: approved.state,
            steps: approved.steps.length,
            budget: planBudget(approved),
            note: 'Approved on the person\'s word. Name the step in every relay (step: <n>), and report when the budget is spent.',
          }
        }
        const request = typeof args?.request === 'string' ? args.request.trim() : ''
        if (request === '') return refusal({ reason: 'plan-request-missing' })
        const steps = Array.isArray(args?.steps) ? args.steps : []
        if (steps.length === 0) return refusal({ reason: 'plan-steps-missing' })
        if (steps.length > MAX_PLAN_STEPS) return refusal({ reason: 'plan-too-many-steps' })
        const built = []
        for (const [index, candidate] of steps.entries()) {
          const ask = typeof candidate?.ask === 'string' ? candidate.ask.trim() : ''
          if (ask === '') return refusal({ reason: 'plan-steps-missing' })
          const resolved = await resolveTarget(ctx, deps, from, candidate?.peer, false)
          if (resolved.error !== undefined) {
            return refusal({ ...resolved, detail: `step ${index + 1}: ${resolved.error}` })
          }
          built.push({
            to: resolved.entry.sessionId,
            toName: resolved.entry.name,
            ask: limit(ask, 1_000),
            relays: 0,
          })
        }
        const mandate = mandateOf(safeSession(ctx, from))
        const plan = await deps.store.setPlan(key, {
          planId: (current?.planId ?? 0) + 1,
          state: 'proposed',
          at: Date.now(),
          decidedAt: null,
          from,
          fromName: await deps.nameOf(from),
          request: limit(request, 4_000),
          // The card's own language, resolved once: the hub's word if it gave one, else the
          // language the person's quoted request is written in.
          language: cardLanguage({ declared: typeof args?.language === 'string' ? args.language : null, texts: [request] }),
          mandateId: mandate?.id ?? null,
          steps: built,
          used: 0,
        })
        // The review card is the decision surface: the person answers it in the
        // conversation while this call waits, and the state it leaves behind goes back to
        // the hub as the tool result.
        const review = await askPlanReview(ctx, deps, key, plan, exec)
        return {
          ok: true,
          planId: plan.planId,
          state: review.state,
          steps: plan.steps.length,
          budget: planBudget(plan),
          note: review.note,
        }
      },
    },
    {
      name: TOOLS.decision,
      description: 'Record a decision the work needs, or show the person everything that was decided for them. A light one — a switch, a default, a flag, something they can flip later without changing the shape of the project — you take yourself: record it with the option you took and why, and get on with the work; they are all shown to the person when the plan ends, and they can change them then, so take the recommended option instead of stopping. A structural one — which database, which protocol, a new dependency, a public interface, anything that changes the shape of the project — is not yours to take: record it with the option you recommend and the alternatives, and the person is asked before anything depends on it.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['record', 'review'], description: 'record (default) writes one decision; review shows the person every light decision taken since the last review.' },
          question: { type: 'string', description: 'What had to be decided, as one question.' },
          chosen: { type: 'string', description: 'The option taken — or, for a structural decision, the one you recommend.' },
          why: { type: 'string', description: 'One or two sentences of why; the person reads them.' },
          weight: { type: 'string', enum: ['light', 'structural'], description: 'light (default) is yours to take; structural is the person\'s.' },
          alternatives: { type: 'array', items: { type: 'string' }, description: 'For a structural decision: the other options the person can pick.' },
          language: { type: 'string', description: "The language the person writes in, as an ISO 639-1 tag such as 'it'. The plugin writes its own card text in it; leave it out and the language is read from the plan in force." },
        },
        required: [],
        additionalProperties: false,
      },
      output: jsonOutput({
        ok: { type: 'boolean' },
        decisionId: { type: 'number' },
        weight: { type: 'string' },
        chosen: { type: 'string' },
        reviewed: { type: 'number' },
        error: { type: 'string' },
        hint: { type: 'string' },
      }),
      async execute(args, exec) {
        const from = senderOf(exec)
        if (from === null) throw new Error('relay_decision needs a calling session')
        const key = deps.keyFor(from)
        const plan = deps.store.plan(key)
        // Decisions belong to the hub and the person; a member reports instead.
        const decider = deps.hubOf(from)
        if (deps.store.settings(key).obedience === 'strict' && typeof decider === 'string' && decider !== '' && from !== decider) {
          return refusal({ reason: 'obey-hub-plan' })
        }
        if (args?.action === 'review') {
          const review = await reviewDecisionsWithPerson(ctx, deps, key, from, exec)
          return { ok: true, reviewed: review.reviewed, note: review.note }
        }
        const question = typeof args?.question === 'string' ? args.question.trim() : ''
        if (question === '') return refusal({ reason: 'decision-question-missing' })
        const chosen = typeof args?.chosen === 'string' ? args.chosen.trim() : ''
        if (chosen === '') return refusal({ reason: 'decision-chosen-missing' })
        const weight = args?.weight === undefined || args?.weight === null ? 'light' : args.weight
        if (weight !== 'light' && weight !== 'structural') return refusal({ reason: 'decision-weight-unknown' })
        const why = typeof args?.why === 'string' && args.why.trim() !== '' ? limit(args.why.trim(), 1_000) : null
        if (weight === 'light') {
          const entry = await deps.store.appendDecision(key, {
            at: Date.now(),
            planId: plan?.planId ?? null,
            from,
            question: limit(question, 500),
            chosen: limit(chosen, 500),
            why,
            weight,
            source: 'hub',
          })
          return {
            ok: true,
            decisionId: entry.id,
            weight: entry.weight,
            note: 'Recorded, and yours to take: get on with the work. It is shown to the person when the plan is closed or reviewed, and they can change it then.',
          }
        }
        // Structural: the person decides, before anything depends on it.
        const alternatives = Array.isArray(args?.alternatives)
          ? args.alternatives
            .filter((value) => typeof value === 'string' && value.trim() !== '')
            .slice(0, 6)
            .map((value) => limit(value.trim(), 200))
          : []
        const strings = cardStrings(cardLanguage({
          declared: typeof args?.language === 'string' ? args.language : plan?.language ?? null,
          texts: [typeof plan?.request === 'string' ? plan.request : ''],
        }))
        const answer = answerOf(await askPerson(ctx, deps, from, {
          id: DECISION_ID,
          header: strings.decisionHeader,
          question: limit(question, 500),
          ...(why === null ? {} : { detail: `${strings.whyLabel}: ${why}` }),
          options: [
            { label: `${limit(chosen, 200)}${strings.recommended}` },
            ...alternatives.map((label) => ({ label })),
          ],
        }, exec), DECISION_ID)
        if (answer === null || (answer.selected === null && answer.custom === null)) {
          return refusal({ reason: 'decision-unanswered' })
        }
        const taken = answer.selected === null
          ? answer.custom
          : answer.selected.endsWith(strings.recommended)
            ? answer.selected.slice(0, -strings.recommended.length)
            : answer.selected
        const entry = await deps.store.appendDecision(key, {
          at: Date.now(),
          planId: plan?.planId ?? null,
          from,
          question: limit(question, 500),
          chosen: limit(taken, 500),
          why,
          weight,
          source: 'person',
          // The person just decided this one, so there is nothing to show them later: it
          // is recorded for the record, and the end-of-work review keeps to the choices
          // the hub made alone.
          reviewedAt: Date.now(),
        })
        return {
          ok: true,
          decisionId: entry.id,
          weight: entry.weight,
          chosen: entry.chosen,
          note: `The person decided: "${entry.chosen}". Build on that answer, not on your recommendation.${answer.custom === null ? '' : ` They added: ${answer.custom}`}`,
        }
      },
    },
  ]
  // Every relay tool is safe to run beside a sibling call: the two reads touch no
  // state, and a delivery takes its in-flight slot synchronously before its first
  // await. This declaration is what lets the driver overlap the calls a fan-out
  // produces, instead of serializing one relay per step.
  return definitions.map((definition) => ({ ...definition, isConcurrencySafe: () => true }))
}

/**
 * Adopt the relays a previous process left waiting.
 *
 * The log is durable, so a relay whose turn already closed while the app was down
 * can still be answered; one whose target is gone is closed as expired instead of
 * being silently forgotten.
 *
 * @param ctx - Plugin context.
 * @param deps - Relay state.
 * @param store - The relay store.
 */
function recoverWaitingRelays(ctx, deps, store) {
  let highest = 0
  for (const [, record] of store.entries()) {
    for (const entry of record.relays) {
      if (Number.isSafeInteger(entry.relayId) && entry.relayId > highest) highest = entry.relayId
    }
  }
  deps.setSequence(highest)
  for (const [key, record] of store.entries()) {
    for (const entry of record.relays) {
      if (entry.state !== 'waiting') continue
      const target = safeSession(ctx, entry.to)
      if (target === undefined) {
        void store.updateRelay(key, entry.relayId, { state: 'expired', reason: 'target-not-live-at-boot' })
          .catch((error) => warn(ctx, `expiring relay #${entry.relayId} failed: ${message(error)}`, TAG))
        continue
      }
      // A relay the record cannot identify, or whose position it does not carry, can
      // never be matched with the turn that answers it: close it instead of holding
      // its slot open. The identity names the turn; the position is what proves the
      // delivery was committed at all.
      if (typeof entry.messageId !== 'string' || entry.messageId === '') {
        void store.updateRelay(key, entry.relayId, { state: 'expired', reason: 'request-identity-unknown' })
          .catch((error) => warn(ctx, `expiring relay #${entry.relayId} failed: ${message(error)}`, TAG))
        continue
      }
      if (!Number.isSafeInteger(entry.insertedSeq)) {
        void store.updateRelay(key, entry.relayId, { state: 'expired', reason: 'request-position-unknown' })
          .catch((error) => warn(ctx, `expiring relay #${entry.relayId} failed: ${message(error)}`, TAG))
        continue
      }
      const pending = {
        relayId: entry.relayId,
        from: entry.from,
        to: entry.to,
        toName: entry.toName ?? shortId(entry.to),
        fromName: entry.fromName ?? shortId(entry.from),
        key,
        chain: entry.chain ?? [shortId(entry.from)],
        hops: entry.hops ?? 1,
        messageId: entry.messageId ?? null,
        insertedSeq: Number.isSafeInteger(entry.insertedSeq) ? entry.insertedSeq : null,
        claimedTurn: null,
        claimedSeq: null,
        ourTurn: null,
        state: 'waiting',
        startedAt: entry.at ?? Date.now(),
        settlement: deferred(),
      }
      deps.pending.set(pending.relayId, pending)
      const existing = deps.inbound.get(pending.to)
      if (existing === undefined || pending.hops >= existing.hops) {
        deps.inbound.set(pending.to, {
          relayId: pending.relayId,
          chain: pending.chain,
          hops: pending.hops,
          from: pending.from,
        })
      }
      const progress = progressFrom(target, pending)
      if (progress.turn !== null) pending.ourTurn = progress.turn
      if (!progress.done) continue
      void settleRelay(ctx, deps, pending).catch((error) => {
        warn(ctx, `recovering relay #${pending.relayId} failed: ${message(error)}`, TAG)
        pending.state = 'failed'
        deps.pending.delete(pending.relayId)
        deps.release(pending.to)
      })
    }
  }
}

// ------------------------------------------------------------------ install

/**
 * Register one tool definition for one agent.
 *
 * @param ctx - Plugin context.
 * @param deps - Relay state.
 * @param agent - Agent whose model may use the tools.
 * @param definitions - The four definitions.
 */
function installTools(ctx, deps, agent, definitions) {
  const register = (service, scoped) => {
    const disposers = []
    for (const definition of definitions) {
      disposers.push(scoped
        ? service.register(definition)
        : service.register(definition, { when: (context) => context.agent?.id === agent.id }))
    }
    return () => {
      for (const dispose of disposers.reverse()) {
        try {
          dispose()
        } catch (error) {
          warn(ctx, `removing a relay tool of ${agent.id} failed: ${message(error)}`, TAG)
        }
      }
    }
  }
  const scoped = agent.ctx?.tools
  if (scoped !== undefined && typeof scoped.register === 'function') {
    try {
      const dispose = register(scoped, true)
      deps.toolMode = 'scoped'
      return dispose
    } catch (error) {
      warn(ctx, `registering the relay tools in the scope of ${agent.id} failed: ${message(error)}`, TAG)
    }
  }
  const global = ctx.tools
  if (global !== undefined && typeof global.register === 'function') {
    try {
      const dispose = register(global, false)
      deps.toolMode = 'global-when'
      return dispose
    } catch (error) {
      warn(ctx, `registering the relay tools globally for ${agent.id} failed: ${message(error)}`, TAG)
    }
  }
  deps.toolMode = 'none'
  warn(ctx, `the relay tools are unavailable for ${agent.id}: no tools service in the agent scope or globally`, TAG)
  return null
}

/**
 * Compose what one session is told about its siblings.
 *
 * The notice is guidance, not authority: it names the peers and the tools, and it
 * sends the model back to `workspace_peers` for the live list.
 *
 * @param catalogue - The caller's peer catalogue.
 * @param sessionId - The session this notice belongs to.
 * @param hubSessionId - The workspace's designated hub, if any.
 * @param hubOnly - Whether the workspace routes every relay through the hub.
 * @param planGate - Whether work needs a plan the person approved.
 * @param obedience - How far a sibling may go on its own initiative.
 * @returns The context text, or an empty string when there is nothing to say.
 */
function composeNotice(catalogue, sessionId, hubSessionId, hubOnly, planGate, obedience) {
  const workspace = catalogue.workspace
  if (workspace === null || catalogue.entries.length === 0) return ''
  const hubKnown = hubSessionId !== null && hubSessionId !== undefined
  const isHub = hubKnown && hubSessionId === sessionId
  // The notice must not invite what the delivery refuses: with the routing closed, a
  // session that is not the hub is told to address the hub, not "one of them".
  const closed = hubOnly === true && hubKnown
  const lines = [
    `Relay: this session shares the workspace "${workspace.title ?? workspace.path ?? '?'}" with:`,
    ...catalogue.entries.map((entry) => {
      const state = entry.live ? '' : ' — not open'
      const hub = entry.hub ? ' — designated hub' : ''
      return `- ${entry.name}${state}${hub}`
    }),
  ]
  if (closed) {
    lines.push(isHub
      ? 'Work in this workspace is routed through this session: the other sessions may address only the hub, so a request between two of them has to come through you.'
      : 'Work in this workspace is routed through the hub: you may address only the hub, and a relay addressed to another sibling is refused — ask the hub to pass the request on.')
  }
  // The plan paragraph says who decides, and at the strict level that is not the reader:
  // the same notice must not invite a decision the tools then refuse.
  const planningLine = planGate !== true
    ? 'relay_plan files a plan for the person to approve, and relay_decision records the decisions the work needs; this workspace requires neither.'
    : isHub || obedience !== 'strict'
      ? 'Plan the work before you ask anyone: relay_plan files the plan, the person is asked to approve it with a card in this conversation, and nothing of yours is delivered before that. Decisions go through relay_decision: the light ones you take (with the recommended option) and record, the structural ones you record and the person answers.'
      : 'Plan the work before you ask anyone: relay_plan files the plan, the person is asked to approve it with a card in this conversation, and nothing of yours is delivered before that. You take no decision of your own: report what you found, and the hub or the person decides.'

  lines.push(
    `${closed && !isHub ? 'Ask the hub' : 'Ask one of them'} with tell_session (returns at once; its answer arrives later as a new message) or ask_session (waits for the answer within a timeout). A session that is not open is started when you send to it. Read what another session changed with peer_changes, and get the live list with workspace_peers.`,
    'Independent requests to several siblings are delivered in parallel when you send them in the same step. Use ask_sessions to collect every answer before you write one report; use tell_session, one call per sibling, when you can report each answer as it arrives.',
    planningLine,
    'Address a session by the name above, which is that session\'s own title. If a name is unknown or ambiguous, ask the person which session they meant instead of guessing.',
  )
  if (hubKnown) {
    lines.push(isHub
      ? 'The person designated this session as the hub of the workspace: coordinate the others from here when work crosses more than one session.'
      : 'When work crosses more than one session, coordinate through the designated hub.')
  }
  // What a sibling may do on its own. This is the person's level, and the only lever this
  // plugin has over how a session behaves: the two ends of it are enforced by the tools — a
  // member's own relay, its plan and its decisions are refused at the strict level — and
  // everything else is said here, in the prompt, where a model actually reads it.
  if (hubKnown && obedience === 'strict') {
    lines.push(isHub
      ? 'The other sessions follow this one and take no initiative of their own: put every choice inside the request, and expect a sibling to stop and ask instead of deciding for you.'
      : 'Follow the hub and take no initiative of your own: do exactly what it asked, and nothing more — no extra files, no refactorings, no improvement nobody asked for. If the request is unclear or needs a choice, say so in your closing message and stop: the hub reads it and comes back. Do not start relays of your own, and do not record decisions: report what you found. The one exception is asking the person: when a direct message from them needs the hub, you may call the relay tool and the person is asked on a card in this conversation whether to allow it, for that turn only; if they deny or cannot be asked, nothing is sent and you answer them here.')
  } else if (hubKnown && obedience === 'free') {
    lines.push(isHub
      ? 'The other sessions here may act on their own initiative: keep the requests narrow if you do not want them to wander.'
      : 'You may start work of your own where it clearly serves what was asked, and take the decisions your part needs.')
  }

  if (planGate === true && hubKnown) {
    lines.push(isHub
      ? 'The person approves the work here before it starts: file the plan with relay_plan — their request quoted as they wrote it, then one step per session you mean to ask; the person is asked to approve it with a card in this conversation, and their turn comes back as this call\'s result. Until they authorize it every relay you send is refused. One step is worth two relays and the whole plan no more than its steps allow. Decisions the work needs go through relay_decision: a light one — a switch, a default, a flag they can flip later — take the recommended option yourself and record it, because they are all shown to them when you close the plan; a structural one — which database, which protocol, a new dependency, the shape of the project — record it too, and the person is asked before anything depends on it.'
      : 'Work here runs on a plan the hub files and the person approves. If you need something from a sibling, put it in your closing message: that answer goes back to the hub by itself. A relay of your own is not the way to report: when a direct message from the person asks for it, they are first asked on a card in this conversation to allow it for that turn, and the approved plan still bounds what can be sent.')
    if (!isHub && obedience !== 'strict') {
      lines.push('Take the light decisions your own work needs and record them with relay_decision, so the person sees them; a structural one is theirs, so record it and they are asked.')
    }
  }
  return lines.join('\n')
}

/**
 * Rebuild one session's notice from the current catalogue.
 *
 * The prompt section must answer synchronously, so the text is composed here and
 * cached; a stale notice only affects guidance, because the tools always read the
 * live catalogue.
 *
 * @param ctx - Plugin context.
 * @param deps - Relay state.
 * @param sessionId - Session whose notice changes.
 */
async function refreshNotice(ctx, deps, sessionId) {
  try {
    await deps.store.load()
    const hub = deps.hubOf(sessionId)
    const catalogue = await peerCatalogue(ctx, sessionId, {
      hubSessionId: hub,
      cache: deps.titles,
    })
    const settings = deps.store.settings(deps.keyFor(sessionId))
    deps.notices.set(sessionId, composeNotice(
      catalogue,
      sessionId,
      hub,
      settings.hubOnly,
      settings.planGate,
      settings.obedience,
    ))
  } catch (error) {
    warn(ctx, `building the peer notice for ${sessionId} failed: ${message(error)}`, TAG)
  }
}

/**
 * Resolve what one panel request names.
 *
 * The panel opens from the workspace row, which is not a session, so a request may
 * name either a session (whose workspace is then looked up) or a workspace id
 * directly. Both resolve to the durable record key the configuration lives under.
 *
 * @param ctx - Plugin context.
 * @param deps - Relay state.
 * @param source - The request's `sessionId` and/or `workspaceId`.
 * @returns The session (or `null`), the record key, and the workspace shape.
 */
function panelScope(ctx, deps, source) {
  const session = source.sessionId
  if (typeof session === 'string' && session !== '') {
    const sessionId = sessionIdOf(session)
    return { sessionId, key: deps.keyFor(sessionId), workspace: null }
  }
  const requested = sessionIdOf(source.workspaceId)
  const registry = optional(ctx, 'workspaceRegistry')
  const workspace = registry !== undefined && typeof registry.get === 'function' ? registry.get(requested) : undefined
  if (workspace === undefined) {
    throw new RequestError(404, 'workspace-not-found', `no workspace is registered as "${requested}"`)
  }
  return {
    sessionId: null,
    key: `workspace:${workspace.id ?? workspace.path ?? requested}`,
    workspace: {
      id: workspace.id ?? null,
      title: workspace.title ?? null,
      path: workspace.path ?? null,
      sessionIds: Array.isArray(workspace.sessionIds) ? [...workspace.sessionIds] : [],
      via: 'registry',
    },
  }
}

/**
 * The words of a card, in the language of the conversation the plan came out of.
 *
 * The plan carries the language it was filed with; a plan filed before this existed carries
 * none, and the person's own quoted request is read instead. Both end in English when
 * nothing says otherwise.
 *
 * @param plan - The plan in force, or `null`.
 * @returns The frame of the card.
 */
function cardText(plan) {
  const request = plan === null || plan === undefined || typeof plan.request !== 'string' ? [] : [plan.request]
  return cardStrings(plan?.language ?? cardLanguage({ texts: request }))
}

/** The plan as the review card shows it: the request it answers, then the steps. */
function planReviewText(plan, strings) {
  return [
    `${strings.requestLabel}: ${plan.request}`,
    '',
    ...plan.steps.map((step) => `${step.n}. ${step.toName ?? shortId(step.to)} — ${step.ask}`),
    '',
    strings.budgetLine(planBudget(plan), PLAN_PER_STEP),
  ].join('\n')
}

/**
 * Put a filed plan in front of the person as a review card in their own conversation,
 * and apply the answer.
 *
 * The card is the platform's own review surface and the wait is the tool call's own —
 * which is how the platform's plan review and `ask_user_question` behave: the person
 * answers a click in the chat while the hub's turn waits on it, and the tool result
 * carries the outcome back to the hub. A dismissed card is not an approval: the plan
 * stays filed, nothing runs, and the hub's own path still lets the person authorize it in
 * words.
 *
 * @param ctx - Plugin context.
 * @param deps - Relay state.
 * @param key - Workspace key.
 * @param plan - The plan as filed.
 * @param exec - The execution asking, for its agent and its abort signal.
 * @returns The state the plan ended in, and what to tell the model.
 */
async function askPlanReview(ctx, deps, key, plan, exec) {
  const questions = optional(ctx, 'userQuestions')
  const agent = exec?.agent ?? deps.agentOf(plan.from)
  if (questions === undefined || typeof questions.ask !== 'function' || agent === undefined) {
    return {
      state: plan.state,
      note: 'No review card is available in this composition. Ask the person in chat what they want, and record their go-ahead with action "approve". Nothing of yours is delivered before that.',
    }
  }
  let answer
  const strings = cardText(plan)
  // Where the plan is read: in the card the person is already looking at, or in the
  // platform's plan-review panel beside the conversation. The intent is the platform's
  // presentation switch and nothing else - the protocol, the ids and the labels we read an
  // answer back by are the same either way.
  const settings = deps.store.settings(key)
  const surface = settings.planCard === 'sidebar' ? 'sidebar' : 'chat'
  const approveLabel = settings.planPreselect === false ? strings.approve : `${strings.approve}${PRESELECTED_SUFFIX}`
  try {
    answer = await questions.ask({
      questions: [{
        id: PLAN_REVIEW_ID,
        header: strings.planHeader,
        question: strings.planQuestion(plan.planId, plan.steps.length, planBudget(plan)),
        detail: planReviewText(plan, strings),
        // Marked recommended, which is how the platform preselects it.
        options: [
          { label: approveLabel, description: strings.approveWhy },
          { label: strings.refuse, description: strings.refuseWhy },
        ],
        ...(surface === 'sidebar' ? { intent: { kind: 'plan-review', approve: approveLabel } } : {}),
      }],
      agent,
      ...(exec?.signal === undefined ? {} : { signal: exec.signal }),
    })
  } catch (error) {
    // Dismissed, aborted or interrupted: not an approval. The plan stays where it is.
    warn(ctx, `the review of plan #${plan.planId} ended without an answer: ${message(error)}`, TAG)
    return {
      state: plan.state,
      note: 'The review ended without a decision, so the plan stays filed and nothing is delivered. Ask the person in chat, or file the plan again to show the card again.',
    }
  }
  const item = Array.isArray(answer?.answers)
    ? answer.answers.find((entry) => entry.id === PLAN_REVIEW_ID)
    : undefined
  const chosen = item !== undefined && Array.isArray(item.selected) && item.selected.length === 1
    ? item.selected[0]
    : null
  const said = typeof item?.custom === 'string' && item.custom.trim() !== '' ? limit(item.custom.trim(), 200) : null
  if (chosen === null && said === null) {
    // Nothing came back that names this question: no decision was made, and recording a
    // refusal would put words in the person's mouth.
    return {
      state: plan.state,
      note: 'The review ended without a decision, so the plan stays filed and nothing is delivered. Ask the person in chat, or file the plan again to show the card again.',
    }
  }
  // Any answer that is not the approve option is a refusal: the card offers two, and a
  // reply in the person's own words is their answer too.
  // The marker is the platform's, and whether it comes back on the chosen label depends on
  // which surface answered, so the verdict is read from the label either way.
  const bare = (label) => typeof label === 'string' && label.endsWith(PRESELECTED_SUFFIX)
    ? label.slice(0, -PRESELECTED_SUFFIX.length)
    : label
  const approved = bare(chosen) === strings.approve
  let updated = null
  try {
    updated = await deps.store.updatePlan(key, {
      state: approved ? 'approved' : 'rejected',
      decidedAt: Date.now(),
      decidedBy: 'review',
      decidedFrom: said,
    })
  } catch (error) {
    warn(ctx, `recording the review of plan #${plan.planId} failed: ${message(error)}`, TAG)
    return { state: plan.state, note: 'The person answered, but the answer could not be recorded: ask them in chat and record it with action "approve".' }
  }
  if (updated === null) return { state: plan.state, note: 'The plan is no longer in force: file it again if the work is still wanted.' }
  const head = approved
    ? `Approved by the person. Work inside these steps and name the step in every relay (step: <n>); each step is worth ${PLAN_PER_STEP} relays and the plan ${planBudget(updated)} in total. When it is spent, report and ask.`
    : 'Refused by the person: nothing is delivered, and a new plan needs their authorization.'
  return { state: updated.state, note: said === null ? head : `${head}\n\nWhat they said: ${said}` }
}

// ---------------------------------------------------------------- decisions

/**
 * Ask the person one question, in the hub's conversation.
 *
 * The card belongs where the person already is, and the hub is the session they talk to:
 * a member asking for a structural decision puts the card in the hub's chat, not in its
 * own. An unavailable channel, a dismissal or an aborted turn all read as "no answer".
 *
 * @param ctx - Plugin context.
 * @param deps - Relay state.
 * @param from - The session asking.
 * @param question - One `AskUserQuestionItem`-shaped question.
 * @param exec - The tool execution asking, for its abort signal and its own agent.
 * @returns The answer batch, or `null` when the person did not answer.
 */
async function askPerson(ctx, deps, from, question, exec) {
  const questions = optional(ctx, 'userQuestions')
  if (questions === undefined || typeof questions.ask !== 'function') return null
  const hub = deps.hubOf(from)
  const agent = (typeof hub === 'string' && hub !== '' ? deps.agentOf(hub) : undefined) ?? exec?.agent
  if (agent === undefined || agent === null) return null
  try {
    return await questions.ask({
      questions: [question],
      agent,
      ...(exec?.signal === undefined ? {} : { signal: exec.signal }),
    })
  } catch (error) {
    warn(ctx, `the question "${question.header ?? question.id}" ended without an answer: ${message(error)}`, TAG)
    return null
  }
}

/** The one answer given to one question of a batch, or `null` when none came back. */
function answerOf(answer, id) {
  const item = Array.isArray(answer?.answers) ? answer.answers.find((entry) => entry.id === id) : undefined
  if (item === undefined) return null
  const selected = Array.isArray(item.selected) && item.selected.length === 1 ? item.selected[0] : null
  const custom = typeof item.custom === 'string' && item.custom.trim() !== '' ? item.custom.trim() : null
  return { selected, custom }
}

/** One decision as the model and the panel read it. */
function decisionView(entry) {
  return {
    id: entry.id,
    at: entry.at,
    planId: entry.planId,
    weight: entry.weight,
    source: entry.source,
    question: entry.question,
    chosen: entry.chosen,
    why: entry.why,
    reviewedAt: entry.reviewedAt,
  }
}

/** The decisions the person has not seen, as the review card lists them. */
function decisionReviewText(decisions) {
  return decisions
    .map((entry, index) => {
      const why = entry.why === null ? '' : `\n   (${entry.why})`
      return `${index + 1}. ${entry.question}\n   → ${entry.chosen}${why}`
    })
    .join('\n\n')
}

/** The light decisions the person has not seen yet. */
function openDecisions(store, key) {
  return store.decisions(key).filter((entry) => entry.reviewedAt === null && entry.weight === 'light')
}

/**
 * Show the person everything decided for them, and take their verdict.
 *
 * This is the other half of letting the hub decide light things alone: nothing it chose
 * on its own stays invisible. Confirming marks them reviewed; anything else leaves them
 * open and hands the person's words back to the hub.
 *
 * @param ctx - Plugin context.
 * @param deps - Relay state.
 * @param key - Workspace key.
 * @param from - The session asking.
 * @param exec - The tool execution asking.
 * @returns How many decisions were closed, and what to tell the model.
 */
async function reviewDecisionsWithPerson(ctx, deps, key, from, exec) {
  const decisions = openDecisions(deps.store, key)
  if (decisions.length === 0) {
    return { reviewed: 0, note: 'Nothing has been decided for the person since the last review.' }
  }
  const plan = deps.store.plan(key)
  const strings = cardText(plan)
  const answer = answerOf(await askPerson(ctx, deps, from, {
    id: DECISION_REVIEW_ID,
    header: strings.decisionsHeader,
    question: strings.decisionsQuestion(decisions.length),
    detail: decisionReviewText(decisions),
    options: [
      { label: strings.confirm, description: strings.confirmWhy },
      { label: strings.change, description: strings.changeWhy },
    ],
  }, exec), DECISION_REVIEW_ID)
  if (answer === null || (answer.selected === null && answer.custom === null)) {
    return { reviewed: 0, note: 'The review was not answered: the decisions stay open and the relay panel lists them.' }
  }
  if (answer.selected !== strings.confirm) {
    return {
      reviewed: 0,
      note: `The person wants changes${answer.custom === null ? '' : `: ${answer.custom}`}. Ask them what to change; the decisions stay open.`,
    }
  }
  const reviewed = await deps.store.reviewDecisions(key)
  return {
    reviewed,
    note: `The person confirmed all ${reviewed} decision${reviewed === 1 ? '' : 's'}${answer.custom === null ? '' : `. They added: ${answer.custom}`}.`,
  }
}

/**
 * Tell the hub what the person decided about its plan.
 *
 * The notice is an agent message, not a person's message: the mandate a plan answers
 * must not move because the plugin reported a decision.
 *
 * @param ctx - Plugin context.
 * @param deps - Relay state.
 * @param plan - The plan the person just decided on.
 * @param state - approved, rejected or closed.
 * @returns Whether the hub was reached.
 */
async function announcePlanDecision(ctx, deps, plan, state) {
  if (plan === null) return false
  const agent = deps.agentOf(plan.from)
  if (agent === undefined || typeof agent.followup !== 'function') return false
  try {
    const built = await buildRelayMessage(plan.from, planDecisionText(plan, state), 'notice')
    agent.followup(built.message)
    return true
  } catch (error) {
    warn(ctx, `telling the hub about plan #${plan.planId} failed: ${message(error)}`, TAG)
    return false
  }
}

/**
 * Install the relay: per-agent tools, the chain guards, the return leg, and the
 * live-probe route.
 *
 * @param ctx - Plugin context.
 * @param config - Normalized row config.
 */
export function applyRelay(ctx, config) {
  let sequence = 0
  const defaults = {
    maxHops: Number.isSafeInteger(config.relayMaxHops) ? config.relayMaxHops : DEFAULT_MAX_HOPS,
    maxInFlight: Number.isSafeInteger(config.relayMaxInFlight) ? config.relayMaxInFlight : DEFAULT_MAX_IN_FLIGHT,
    askTimeoutMs: Number.isSafeInteger(config.relayAskTimeoutMs) ? config.relayAskTimeoutMs : DEFAULT_ASK_TIMEOUT_MS,
    // Absent config means closed: the safe side of the routing rule.
    hubOnly: config.relayHubOnly === undefined ? DEFAULT_HUB_ONLY : config.relayHubOnly !== false,
    // Absent config means the gate is on: nothing is relayed before the person
    // approves a plan.
    planGate: config.relayPlanGate === undefined ? DEFAULT_PLAN_GATE : config.relayPlanGate !== false,
    // Absent config means the strict level: a sibling does what it was asked.
    obedience: typeof config.relayObedience === 'string' ? config.relayObedience : DEFAULT_OBEDIENCE,
    // Where a plan is read when the person is asked: the card of the conversation is the
    // default, because that is the surface they are already answering on.
    planCard: config.relayPlanCard === 'sidebar' ? 'sidebar' : DEFAULT_PLAN_CARD,
    // The person's choice, and on by default: the approve option is the preselected one.
    planPreselect: config.relayPlanPreselect !== false,
  }
  const store = createRelayStore(ctx, config.relayStorePath ?? defaultRelayStorePath(), defaults)
  const deps = {
    config,
    store,
    applied: new Map(),
    toolMode: 'none',
    titles: new Map(),
    pending: new Map(),
    inbound: new Map(),
    /** session id -> the peer notice its prompt section answers with. */
    notices: new Map(),
    /** session id -> { key, at }: which workspace record this session belongs to. */
    keys: new Map(),
    /** `session\0turn` -> true: the person allowed this turn to reach the hub. Never reused. */
    hubGrants: new Map(),
    /** `session\0turn` -> { promise }: one consent card per turn, shared by concurrent relays. */
    hubConsentPending: new Map(),
    /** The hub that applies: the stored choice, otherwise the oldest member. */
    hubOf(sessionId) {
      return effectiveHub(workspaceOf(ctx, sessionId), store.hub(deps.keyFor(sessionId)))
    },
    nextRelayId: () => (sequence += 1),
    /** Move the id sequence past the relays a previous process recorded. */
    setSequence(value) {
      if (Number.isSafeInteger(value) && value > sequence) sequence = value
    },
    agentOf(sessionId) {
      try {
        return ctx.agents.get(sessionId)
      } catch {
        return undefined
      }
    },
    async nameOf(sessionId) {
      const title = await titleOf(ctx, sessionId, deps.titles)
      return title ?? shortId(sessionId)
    },
    /** Drop the chain of one session once nothing waits on it any more. */
    release(sessionId) {
      for (const pending of deps.pending.values()) {
        if (pending.to === sessionId && pending.state === 'waiting') return
      }
      deps.inbound.delete(sessionId)
    },
    /** Which durable workspace record a session belongs to. */
    keyFor(sessionId) {
      const cached = deps.keys.get(sessionId)
      if (cached !== undefined && Date.now() - cached.at < 30_000) return cached.key
      const workspace = workspaceOf(ctx, sessionId)
      const key = workspace === null
        ? `session:${sessionId}`
        : `workspace:${workspace.id ?? workspace.path ?? sessionId}`
      deps.keys.set(sessionId, { key, at: Date.now() })
      return key
    },
  }

  const definitions = toolDefinitions(ctx, deps)

  const install = (agent) => {
    const previous = deps.applied.get(agent.id)
    if (previous !== undefined) {
      deps.applied.delete(agent.id)
      try {
        previous()
      } catch (error) {
        warn(ctx, `disposing the previous relay registrations of ${agent.id} failed: ${message(error)}`, TAG)
      }
    }
    const disposers = []
    const tools = installTools(ctx, deps, agent, definitions)
    if (tools !== null) disposers.push(tools)
    // The notice must live in the agent's own scope: registered anywhere else it
    // would describe one session's peers inside another session's request.
    const promptHost = agent.ctx?.systemPrompt
    if (deps.config.announcePeersToModel !== false
      && promptHost !== undefined
      && typeof promptHost.context === 'function') {
      try {
        disposers.push(promptHost.context({
          name: NOTICE_NAME,
          order: NOTICE_ORDER,
          text: () => deps.notices.get(agent.id) ?? '',
        }))
      } catch (error) {
        warn(ctx, `the peer notice for ${agent.id} could not be registered: ${message(error)}`, TAG)
      }
    }
    deps.applied.set(agent.id, () => {
      deps.notices.delete(agent.id)
      for (const dispose of disposers.reverse()) {
        try {
          dispose()
        } catch (error) {
          warn(ctx, `removing a registration for ${agent.id} failed: ${message(error)}`, TAG)
        }
      }
    })
    void refreshNotice(ctx, deps, agent.id)
  }

  /** Rebuild every installed session's notice after a change that renames peers. */
  const refreshAll = () => {
    for (const sessionId of deps.applied.keys()) void refreshNotice(ctx, deps, sessionId)
  }

  ctx.on('agent/created', ({ agent }) => {
    // A session that just appeared may carry a title nobody could read a moment ago —
    // particularly the name storage did not have for a session that was not live yet.
    // Keeping that absence is what made a sibling unreachable by the name the model had
    // just been shown.
    deps.titles.delete(agent.id)
    install(agent)
  })

  ctx.on('agent/disposed', ({ agent }) => {
    deps.titles.delete(agent.id)
    const dispose = deps.applied.get(agent.id)
    if (dispose !== undefined) {
      deps.applied.delete(agent.id)
      try {
        dispose()
      } catch (error) {
        warn(ctx, `disposing the relay registrations of ${agent.id} failed: ${message(error)}`, TAG)
      }
    }
    // A sibling just closed: every remaining session's notice must say so.
    refreshAll()
  })

  /** Events that can move a relay's flight forward; everything else is noise. */
  const TRACKED = new Set(['turn/start', 'turn/end', 'step/end', 'assistant/message', 'tool/result', 'user/message'])

  ctx.on('session/event', (session, event) => {
    if (event?.type === 'session/title') {
      deps.titles.delete(session?.id)
      refreshAll()
      return
    }
    const sessionId = session?.id
    if (typeof sessionId !== 'string' || !TRACKED.has(event?.type)) return
    for (const pending of [...deps.pending.values()]) {
      if (pending.to !== sessionId || pending.state !== 'waiting') continue
      const progress = progressFrom(session, pending)
      if (progress.turn !== null) pending.ourTurn = progress.turn
      if (!progress.done) continue
      void settleRelay(ctx, deps, pending).catch((error) => {
        warn(ctx, `settling relay #${pending.relayId} failed: ${message(error)}`, TAG)
        pending.state = 'failed'
        deps.pending.delete(pending.relayId)
        deps.release(pending.to)
        pending.settlement.resolve({ relayId: pending.relayId, reason: 'settle-failed', detail: message(error), delivered: false })
      })
    }
  })

  ctx.effect(() => () => {
    for (const [sessionId, dispose] of deps.applied) {
      try {
        dispose()
      } catch (error) {
        warn(ctx, `disposing the relay tools of ${sessionId} on unload failed: ${message(error)}`, TAG)
      }
    }
    deps.applied.clear()
    for (const pending of deps.pending.values()) {
      pending.settlement.resolve({ relayId: pending.relayId, reason: 'plugin-unloaded', delivered: false })
    }
    deps.pending.clear()
    deps.inbound.clear()
    deps.titles.clear()
  }, 'maestro-relay: unload')

  // A previous process may have left relays waiting: adopt them, or close them
  // honestly when the session they were addressed to is gone.
  void store.load().then(() => {
    const problem = store.problem()
    if (problem !== null) warn(ctx, `${problem} — the relay ledger is read-only until it is repaired`, TAG)
    recoverWaitingRelays(ctx, deps, store)
  }).catch((error) => warn(ctx, `loading the relay ledger failed: ${message(error)}`, TAG))

  // Adopt the sessions that are already live: a reload never sees `agent/created`
  // again for them, and their tool registration is runtime-only.
  try {
    for (const agent of ctx.agents.list()) install(agent)
  } catch (error) {
    warn(ctx, `adopting live agents for the relay failed: ${message(error)}`, TAG)
  }

  /**
   * The hub one panel scope reports: the session's own workspace when the request
   * named a session, otherwise the workspace the request named directly.
   */
  const hubOfScope = (scope) => (scope.workspace === null
    ? deps.hubOf(scope.sessionId)
    : effectiveHub(scope.workspace, store.hub(scope.key)))

  /** Answer one route failure with the status its RequestError carries. */
  const fail = (res, error) => {
    send(res, error instanceof RequestError ? error.status : 500, {
      ok: false,
      error: {
        code: error instanceof RequestError ? error.code : 'internal',
        message: message(error),
      },
    })
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: PEERS_ROUTE,
    handler: async (req, res) => {
      try {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          throw new RequestError(405, 'method-not-allowed', 'GET is the supported method')
        }
        const url = new URL(typeof req.url === 'string' ? req.url : '/', 'http://127.0.0.1')
        const scope = panelScope(ctx, deps, {
          sessionId: url.searchParams.get('sessionId'),
          workspaceId: url.searchParams.get('workspaceId'),
        })
        await store.load()
        const hub = hubOfScope(scope)
        const catalogue = scope.workspace === null
          ? await peerCatalogue(ctx, scope.sessionId, {
            hubSessionId: hub,
            cache: deps.titles,
          })
          : await workspaceCatalogue(ctx, scope.workspace, {
            hubSessionId: hub,
            cache: deps.titles,
          })
        send(res, 200, {
          ok: true,
          value: {
            sessionId: scope.sessionId,
            workspaceId: scope.workspace?.id ?? null,
            workspace: catalogue.workspace === null ? null : {
              id: catalogue.workspace.id,
              title: catalogue.workspace.title,
              path: catalogue.workspace.path,
              via: catalogue.workspace.via,
            },
            hub,
            settings: store.settings(scope.key),
            defaults,
            peers: catalogue.entries.map(describePeer),
            storeProblem: store.problem(),
          },
        })
      } catch (error) {
        fail(res, error)
      }
    },
  }), `maestro-relay: ${PEERS_ROUTE} route`)

  // The panel's configuration: the person chooses the hub and sets the limits. The
  // model never writes here — this route is the only way in, and it refuses a value
  // it cannot honour instead of correcting it silently.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: CONFIG_ROUTE,
    handler: async (req, res) => {
      try {
        const url = new URL(typeof req.url === 'string' ? req.url : '/', 'http://127.0.0.1')
        if (req.method === 'GET' || req.method === 'HEAD') {
          const scope = panelScope(ctx, deps, {
            sessionId: url.searchParams.get('sessionId'),
            workspaceId: url.searchParams.get('workspaceId'),
          })
          await store.load()
          send(res, 200, {
            ok: true,
            value: {
              sessionId: scope.sessionId,
              workspaceId: scope.workspace?.id ?? null,
              workspaceKey: scope.key,
              hub: hubOfScope(scope),
              settings: store.settings(scope.key),
              defaults,
              storeProblem: store.problem(),
            },
          })
          return
        }
        if (req.method !== 'PUT') {
          throw new RequestError(405, 'method-not-allowed', 'GET and PUT are the supported methods')
        }
        const body = await readJsonBody(req)
        const scope = panelScope(ctx, deps, { sessionId: body?.sessionId, workspaceId: body?.workspaceId })
        const patchBody = { ...body }
        delete patchBody.sessionId
        delete patchBody.workspaceId
        const parsed = readConfigPatch(patchBody)
        if (parsed.error !== undefined) throw new RequestError(400, 'bad-request', parsed.error)
        if (parsed.patch.hub !== undefined && parsed.patch.hub !== null) sessionIdOf(parsed.patch.hub)
        await store.load()
        const stored = await store.setConfig(scope.key, parsed.patch)
        // The hub changed: every notice of this plugin is rebuilt.
        refreshAll()
        send(res, 200, {
          ok: true,
          value: {
            sessionId: scope.sessionId,
            workspaceId: scope.workspace?.id ?? null,
            workspaceKey: scope.key,
            ...stored,
            defaults,
            storeProblem: store.problem(),
          },
        })
      } catch (error) {
        fail(res, error)
      }
    },
  }), `maestro-relay: ${CONFIG_ROUTE} route`)

  // The plan of one workspace. The person's decision is the only writer, and no relay
  // can reach a panel route; the hub is told the outcome, so it never has to poll.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: PLAN_ROUTE,
    handler: async (req, res) => {
      try {
        const url = new URL(typeof req.url === 'string' ? req.url : '/', 'http://127.0.0.1')
        if (req.method === 'GET' || req.method === 'HEAD') {
          const scope = panelScope(ctx, deps, {
            sessionId: url.searchParams.get('sessionId'),
            workspaceId: url.searchParams.get('workspaceId'),
          })
          await store.load()
          send(res, 200, {
            ok: true,
            value: {
              sessionId: scope.sessionId,
              // A session-scoped read resolves the same workspace record the hub writes to,
              // so it has to name that workspace: the conversation's plan bar opens the
              // panel and sends its decisions by workspace id.
              workspaceId: scope.workspace?.id ?? workspaceOf(ctx, scope.sessionId)?.id ?? null,
              workspaceKey: scope.key,
              hub: hubOfScope(scope),
              planGate: store.settings(scope.key).planGate,
              perStep: PLAN_PER_STEP,
              plan: planView(store.plan(scope.key)),
              decisions: store.decisions(scope.key).slice(-20).map(decisionView),
              storeProblem: store.problem(),
            },
          })
          return
        }
        if (req.method !== 'POST') {
          throw new RequestError(405, 'method-not-allowed', 'GET and POST are the supported methods')
        }
        const body = await readJsonBody(req)
        const scope = panelScope(ctx, deps, { sessionId: body?.sessionId, workspaceId: body?.workspaceId })
        const action = body?.action
        if (!['approve', 'reject', 'close'].includes(action)) {
          throw new RequestError(400, 'bad-request', 'action must be approve, reject or close')
        }
        await store.load()
        const current = store.plan(scope.key)
        if (current === null) throw new RequestError(404, 'plan-missing', 'this workspace has no plan')
        // The panel acts on the plan it showed: a decision about another one is refused
        // instead of being applied to whatever replaced it in the meantime.
        if (body?.planId !== undefined && body.planId !== current.planId) {
          throw new RequestError(409, 'plan-changed', `the plan in force is #${current.planId}`)
        }
        const state = action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : 'closed'
        const plan = await store.updatePlan(scope.key, { state, decidedAt: Date.now(), decidedBy: 'panel' })
        const toldTheHub = await announcePlanDecision(ctx, deps, plan, state)
        send(res, 200, {
          ok: true,
          value: { ...planView(plan), toldTheHub, storeProblem: store.problem() },
        })
      } catch (error) {
        fail(res, error)
      }
    },
  }), `maestro-relay: ${PLAN_ROUTE} route`)

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: LEDGER_ROUTE,
    handler: async (req, res) => {
      try {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          throw new RequestError(405, 'method-not-allowed', 'GET is the supported method')
        }
        const url = new URL(typeof req.url === 'string' ? req.url : '/', 'http://127.0.0.1')
        const scope = panelScope(ctx, deps, {
          sessionId: url.searchParams.get('sessionId'),
          workspaceId: url.searchParams.get('workspaceId'),
        })
        const requested = Number(url.searchParams.get('limit'))
        const limit = Number.isSafeInteger(requested) && requested > 0 ? Math.min(requested, 200) : 50
        await store.load()
        send(res, 200, {
          ok: true,
          value: {
            sessionId: scope.sessionId,
            workspaceId: scope.workspace?.id ?? null,
            workspaceKey: scope.key,
            settings: store.settings(scope.key),
            relays: store.relays(scope.key, limit),
            storeProblem: store.problem(),
          },
        })
      } catch (error) {
        fail(res, error)
      }
    },
  }), `maestro-relay: ${LEDGER_ROUTE} route`)
}
