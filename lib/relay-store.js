/**
 * The durable record of every workspace's relay configuration and traffic.
 *
 * Three things live here, keyed by workspace: who the person designated as hub,
 * the per-workspace limits, and the ledger of relays with their outcome. A session
 * is addressed by its own title, so the store keeps no name of its own. The
 * plugin's own file is separate from the
 * working-directory list on purpose: a broken ledger must not make the directory
 * list unreadable, and each schema then has one owner.
 *
 * The store never wakes anything and never talks to a session: it reads and writes
 * bytes, and the routes validate a patch through {@link readConfigPatch} before it
 * gets here.
 *
 * @module dsh-maestro/lib/relay-store
 */
import { join } from 'node:path'
import { RequestError, createJsonFile, dshHomeDir, message, warn } from './shared.js'

const TAG = 'maestro-relay'

/** Storage schema version written into the JSON file. */
const STORE_VERSION = 1

/** Relays retained per workspace; older ones are dropped on write. */
export const MAX_RELAYS = 200

/** Deployment limits, used when a workspace sets none. */
export const DEFAULT_LIMITS = { maxHops: 3, maxInFlight: 4, askTimeoutMs: 120_000, obedience: 'strict', planCard: 'chat', planPreselect: true }

/** Accepted range of every limit, so a panel value cannot disable a guard. */
const LIMIT_RANGE = {
  maxHops: [1, 8],
  maxInFlight: [1, 16],
  askTimeoutMs: [5_000, 600_000],
}

/** Settings that are switches rather than bounded numbers. */
const SWITCHES = new Set(['hubOnly', 'planGate', 'planPreselect'])

/**
 * How far a sibling may go on its own initiative.
 *
 * `strict` is the default and the level that matches the person's own words: a member
 * does what the hub asked and nothing else. `balanced` is the session mesh as it was
 * before the levels existed, and `free` lets a sibling decide and start work of its own.
 */
export const OBEDIENCE_LEVELS = ['strict', 'balanced', 'free']

/**
 * Settings that are one of a fixed set of words, and the words.
 *
 * `planCard` is where a plan is shown when the person is asked to approve it: in the card of
 * the conversation, which is where they already are, or in the side panel beside it.
 */
export const WORD_SETTINGS = {
  obedience: OBEDIENCE_LEVELS,
  planCard: ['chat', 'sidebar'],
}

/** Bounded text fields of one config patch or ledger entry. */
const MAX_NAME_CHARS = 120
const MAX_TASK_CHARS = 2_000
const MAX_TEXT_CHARS = 8_000

/** Relays one plan step may spend before the plan has to be amended and approved again. */
export const PLAN_PER_STEP = 2

/** Steps one plan may carry, and the text bounds of its own fields. */
export const MAX_PLAN_STEPS = 12
const MAX_REQUEST_CHARS = 4_000
const MAX_ASK_CHARS = 1_000

/** The states a stored plan can be in; anything else is not a plan this version reads. */
const PLAN_STATES = ['proposed', 'approved', 'rejected', 'closed']

/** Decisions one workspace keeps, and the bounds of a decision's own text. */
export const MAX_DECISIONS = 200
const DECISION_WEIGHTS = ['light', 'structural']
const MAX_QUESTION_CHARS = 500
const MAX_CHOSEN_CHARS = 500
const MAX_WHY_CHARS = 1_000

/** What one plan authorizes in total: its steps, two relays each. */
export function planBudget(plan) {
  return Array.isArray(plan?.steps) ? plan.steps.length * PLAN_PER_STEP : 0
}

/** Where the durable record lives when the row config names no path. */
export function defaultRelayStorePath() {
  return join(dshHomeDir(), 'maestro', 'workspace-relay.json')
}

/** Whether a value is an integer inside one accepted range. */
function inRange(value, range) {
  return Number.isSafeInteger(value) && value >= range[0] && value <= range[1]
}

/** A bounded string, or `null` when the value is not one. */
function bounded(value, max) {
  if (typeof value !== 'string') return null
  if (value.length > max) return null
  return value
}

/** One settings map read from disk; `null` reports a malformed map. */
function readSettings(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const settings = {}
  for (const [key, raw] of Object.entries(value)) {
    if (SWITCHES.has(key)) {
      if (typeof raw !== 'boolean') return null
      settings[key] = raw
      continue
    }
    // A word setting is one of a fixed set: a record carrying anything else is not one
    // this version can act on, and reading it back as a value it knows would change what
    // a sibling may do, or where the person reads a plan.
    const words = WORD_SETTINGS[key]
    if (words !== undefined) {
      if (typeof raw !== 'string' || !words.includes(raw)) return null
      settings[key] = raw
      continue
    }
    const range = LIMIT_RANGE[key]
    if (range === undefined || !inRange(raw, range)) return null
    settings[key] = raw
  }
  return settings
}

/** One ledger entry read from disk; `null` reports a malformed entry. */
function readRelay(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  if (!Number.isSafeInteger(value.relayId)) return null
  const from = bounded(value.from, 200)
  const to = bounded(value.to, 200)
  const state = bounded(value.state, 20)
  if (from === null || to === null || state === null) return null
  if (!['waiting', 'answered', 'expired', 'refused'].includes(state)) return null
  const entry = {
    relayId: value.relayId,
    from,
    to,
    state,
    at: Number.isSafeInteger(value.at) ? value.at : 0,
  }
  for (const [key, max] of [['fromName', MAX_NAME_CHARS], ['toName', MAX_NAME_CHARS], ['task', MAX_TASK_CHARS], ['messageId', 200], ['text', MAX_TEXT_CHARS], ['reason', 200], ['workspaceKey', 400]]) {
    const text = value[key] === undefined || value[key] === null ? null : bounded(value[key], max)
    if (text !== null) entry[key] = text
  }
  if (Number.isSafeInteger(value.insertedSeq)) entry.insertedSeq = value.insertedSeq
  if (Number.isSafeInteger(value.hops)) entry.hops = value.hops
  if (Array.isArray(value.chain)) entry.chain = value.chain.filter((part) => typeof part === 'string').slice(0, 16)
  if (Number.isSafeInteger(value.turn)) entry.turn = value.turn
  if (typeof value.delivered === 'boolean') entry.delivered = value.delivered
  return entry
}

/** One plan step read from disk; `null` reports a malformed step. */
function readStep(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const to = bounded(value.to, 200)
  const ask = bounded(value.ask, MAX_ASK_CHARS)
  if (to === null || ask === null) return null
  return {
    to,
    toName: bounded(value.toName, MAX_NAME_CHARS),
    ask,
    relays: Number.isSafeInteger(value.relays) && value.relays >= 0 ? value.relays : 0,
  }
}

/**
 * The plan in force in one workspace, read from disk.
 *
 * The step number is the step's position, never a stored number: a file that says
 * otherwise cannot reorder what the person approved. A record whose plan cannot be
 * read this way is dropped, so an unreadable plan blocks work instead of authorizing
 * it — the safe side of a gate whose whole point is that nothing runs unapproved.
 *
 * @param value - Raw `plan` value from the file.
 * @returns The normalized plan, or `null`.
 */
function readPlan(value) {
  if (value === null || value === undefined) return null
  if (typeof value !== 'object' || Array.isArray(value)) return null
  if (!Number.isSafeInteger(value.planId) || value.planId <= 0) return null
  const state = bounded(value.state, 20)
  const from = bounded(value.from, 200)
  const request = bounded(value.request, MAX_REQUEST_CHARS)
  if (state === null || !PLAN_STATES.includes(state)) return null
  if (from === null || request === null) return null
  const steps = []
  if (Array.isArray(value.steps)) {
    for (const candidate of value.steps) {
      const step = readStep(candidate)
      if (step === null) return null
      steps.push(step)
    }
  }
  if (steps.length === 0 || steps.length > MAX_PLAN_STEPS) return null
  for (const [index, step] of steps.entries()) step.n = index + 1
  return {
    planId: value.planId,
    state,
    at: Number.isSafeInteger(value.at) ? value.at : 0,
    decidedAt: Number.isSafeInteger(value.decidedAt) ? value.decidedAt : null,
    // How it was authorized — the panel, the person's own word, or the hub closing it —
    // and the person's message that word was: read back, so a merge cannot drop it.
    decidedBy: bounded(value.decidedBy, 20),
    decidedFrom: bounded(value.decidedFrom, 200),
    from,
    fromName: bounded(value.fromName, MAX_NAME_CHARS),
    request,
    // The language the plan's cards are written in. A record that predates it carries
    // none, and the card reads the person's quoted request instead.
    language: bounded(value.language, 20),
    mandateId: bounded(value.mandateId, 200),
    steps,
    used: Number.isSafeInteger(value.used) && value.used >= 0 ? value.used : 0,
  }
}

/** One decision read from disk; `null` reports a malformed entry. */
function readDecision(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  if (!Number.isSafeInteger(value.id) || value.id <= 0) return null
  const question = bounded(value.question, MAX_QUESTION_CHARS)
  const chosen = bounded(value.chosen, MAX_CHOSEN_CHARS)
  const weight = bounded(value.weight, 20)
  if (question === null || chosen === null) return null
  if (weight === null || !DECISION_WEIGHTS.includes(weight)) return null
  return {
    id: value.id,
    at: Number.isSafeInteger(value.at) ? value.at : 0,
    planId: Number.isSafeInteger(value.planId) ? value.planId : null,
    from: bounded(value.from, 200),
    question,
    chosen,
    why: bounded(value.why, MAX_WHY_CHARS),
    weight,
    // Who took it: the hub on its own, or the person when it was structural.
    source: bounded(value.source, 20) ?? 'hub',
    reviewedAt: Number.isSafeInteger(value.reviewedAt) ? value.reviewedAt : null,
  }
}

/**
 * Validate one configuration patch coming from the panel.
 *
 * Every refusal names the offending field, because a silently corrected limit is a
 * limit the person did not set. A retired key is refused too, so an old panel
 * cannot keep writing a layer this version no longer reads.
 *
 * @param body - Raw request body.
 * @returns The normalized patch, or a refusal.
 */
export function readConfigPatch(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'the configuration body must be an object' }
  }
  const known = new Set(['hub', 'settings'])
  for (const key of Object.keys(body)) {
    if (!known.has(key)) return { error: `unknown configuration key "${key}"` }
  }
  const patch = {}
  if (body.hub !== undefined) {
    if (body.hub !== null && (typeof body.hub !== 'string' || body.hub === '')) {
      return { error: 'hub must be a session id or null' }
    }
    patch.hub = body.hub
  }
  if (body.settings !== undefined) {
    if (body.settings === null || typeof body.settings !== 'object' || Array.isArray(body.settings)) {
      return { error: 'settings must be an object' }
    }
    const settings = {}
    for (const [key, raw] of Object.entries(body.settings)) {
      if (SWITCHES.has(key)) {
        // A null clears the workspace's own value, so the deployment default applies again.
        if (raw === null) {
          settings[key] = null
          continue
        }
        if (typeof raw !== 'boolean') return { error: `${key} must be a boolean, or null to use the default` }
        settings[key] = raw
        continue
      }
      const words = WORD_SETTINGS[key]
      if (words !== undefined) {
        if (raw === null) {
          settings[key] = null
          continue
        }
        if (typeof raw !== 'string' || !words.includes(raw)) {
          return { error: `${key} must be one of ${words.join(', ')}, or null to use the default` }
        }
        settings[key] = raw
        continue
      }
      const range = LIMIT_RANGE[key]
      if (range === undefined) return { error: `unknown setting "${key}"` }
      if (raw === null) {
        settings[key] = null
        continue
      }
      if (!inRange(raw, range)) {
        return { error: `${key} must be an integer from ${range[0]} to ${range[1]}, or null to use the default` }
      }
      settings[key] = raw
    }
    patch.settings = settings
  }
  return { patch }
}

/**
 * The durable per-workspace record.
 *
 * @param ctx - Plugin context, for logging.
 * @param file - Absolute path of the JSON store.
 * @returns The store handle.
 */
export function createRelayStore(ctx, file, defaults = DEFAULT_LIMITS) {
  /** workspace key -> { hub, settings, relays } */
  const workspaces = new Map()
  const io = createJsonFile(file)
  let loaded = null

  /** Interpret the parsed file; anything this feature cannot trust condemns it. */
  function interpret(parsed) {
    if (parsed === null) return
    if (parsed.version !== STORE_VERSION) {
      io.condemn(`${file}: unsupported version ${JSON.stringify(parsed.version)}`)
      return
    }
    const raw = parsed.workspaces
    if (raw === undefined) return
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      io.condemn(`${file}: "workspaces" must be an object`)
      return
    }
    for (const [key, value] of Object.entries(raw)) {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        warn(ctx, `dropping malformed workspace record ${key} in ${file}`, TAG)
        continue
      }
      const hub = value.hub === undefined || value.hub === null ? null : bounded(value.hub, 200)
      if (value.hub !== undefined && value.hub !== null && hub === null) {
        warn(ctx, `dropping malformed hub of ${key} in ${file}`, TAG)
      }
      // A stored `labels` map is retired state: not read here, and dropped from
      // disk by the next write, so a file written by an older version still loads.
      const settings = value.settings === undefined ? {} : readSettings(value.settings)
      const relays = []
      if (Array.isArray(value.relays)) {
        for (const candidate of value.relays) {
          const entry = readRelay(candidate)
          if (entry === null) {
            warn(ctx, `dropping malformed relay entry of ${key} in ${file}`, TAG)
            continue
          }
          relays.push(entry)
        }
      }
      if (settings === null) {
        warn(ctx, `dropping malformed configuration of ${key} in ${file}`, TAG)
      }
      const plan = readPlan(value.plan)
      if (value.plan !== undefined && value.plan !== null && plan === null) {
        warn(ctx, `dropping a malformed plan of ${key} in ${file}`, TAG)
      }
      const decisions = []
      if (Array.isArray(value.decisions)) {
        for (const candidate of value.decisions) {
          const entry = readDecision(candidate)
          if (entry === null) {
            warn(ctx, `dropping a malformed decision of ${key} in ${file}`, TAG)
            continue
          }
          decisions.push(entry)
        }
      }
      workspaces.set(key, {
        hub,
        settings: settings ?? {},
        plan,
        decisions: decisions.slice(-MAX_DECISIONS),
        relays: relays.slice(-MAX_RELAYS),
      })
    }
  }

  /** Memoized load: the file is read and interpreted before any caller continues. */
  function load() {
    loaded ??= io.load().then(interpret)
    return loaded
  }

  /** The record of one workspace, created empty on first use. */
  function record(key) {
    let found = workspaces.get(key)
    if (found === undefined) {
      found = { hub: null, settings: {}, plan: null, decisions: [], relays: [] }
      workspaces.set(key, found)
    }
    return found
  }

  /** A copy of the plan in force, so a caller cannot mutate the stored record. */
  function planOf(key) {
    const stored = record(key).plan
    return stored === null ? null : { ...stored, steps: stored.steps.map((step) => ({ ...step })) }
  }

  /** The stored shape of the current state. */
  function body() {
    const stored = {}
    for (const [key, value] of workspaces) {
      stored[key] = {
        hub: value.hub,
        settings: value.settings,
        ...(value.plan === null ? {} : { plan: value.plan }),
        ...(value.decisions.length === 0 ? {} : { decisions: value.decisions }),
        relays: value.relays.slice(-MAX_RELAYS),
      }
    }
    return { version: STORE_VERSION, workspaces: stored }
  }

  /** Refuse a write on an unusable file, loudly. */
  function assertWritable() {
    if (!io.writable()) throw new RequestError(503, 'store-unavailable', io.problem())
  }

  return {
    /** Load once; the plugin awaits this before adopting anything. */
    load,
    /** Why the store refuses writes, or `null` when it accepts them. */
    problem() {
      return io.problem()
    },
    /** Effective limits of one workspace. */
    settings(key) {
      return { ...defaults, ...record(key).settings }
    },
    /** The workspace's designated hub, or `null`. */
    hub(key) {
      return record(key).hub
    },
    /** The plan in force in one workspace, or `null`. */
    plan(key) {
      return planOf(key)
    },
    /**
     * Put one plan in force, replacing whatever was there.
     *
     * @param key - Workspace key.
     * @param plan - The plan; validated by the same reader that reads the file.
     */
    async setPlan(key, plan) {
      await load()
      assertWritable()
      const normalized = readPlan(plan)
      if (normalized === null) throw new RequestError(400, 'bad-plan', 'the plan is not in the shape this store writes')
      record(key).plan = normalized
      await io.persist(body())
      return planOf(key)
    },
    /**
     * Merge fields into the plan in force; a no-op when there is none.
     *
     * @param key - Workspace key.
     * @param patch - Fields to merge, such as the state the person decided.
     */
    async updatePlan(key, patch) {
      await load()
      assertWritable()
      const target = record(key)
      if (target.plan === null) return null
      target.plan = { ...target.plan, ...patch }
      await io.persist(body())
      return planOf(key)
    },
    /**
     * Spend one relay of the plan in force.
     *
     * Deliberately synchronous: the delivery gate reads these counters and this is what
     * advances them, so two relays dispatched in the same step cannot both take the
     * last slot of a step. The write is the record, never the guard.
     *
     * @param key - Workspace key.
     * @param step - The step the relay served, when it served one.
     */
    spendPlan(key, step) {
      const target = record(key)
      // Only approved work spends: a plan still waiting for the person authorizes
      // nothing, and its budget must be whole when they approve it.
      if (target.plan === null || target.plan.state !== 'approved') return
      target.plan.used += 1
      if (Number.isSafeInteger(step)) {
        const found = target.plan.steps.find((entry) => entry.n === step)
        if (found !== undefined) found.relays += 1
      }
      void io.persist(body()).catch((error) => warn(ctx, `recording the plan spend of ${key} failed: ${message(error)}`, TAG))
    },
    /** The decisions recorded in one workspace, oldest first. */
    decisions(key) {
      return record(key).decisions.map((entry) => ({ ...entry }))
    },
    /**
     * Record one decision.
     *
     * @param key - Workspace key.
     * @param entry - The decision; its id is assigned here when it carries none.
     */
    async appendDecision(key, entry) {
      await load()
      assertWritable()
      const target = record(key)
      const highest = target.decisions.reduce((max, item) => Math.max(max, item.id), 0)
      const normalized = readDecision({ ...entry, id: Number.isSafeInteger(entry?.id) ? entry.id : highest + 1 })
      if (normalized === null) {
        throw new RequestError(400, 'bad-decision', 'the decision is not in the shape this store writes')
      }
      target.decisions.push(normalized)
      if (target.decisions.length > MAX_DECISIONS) {
        target.decisions.splice(0, target.decisions.length - MAX_DECISIONS)
      }
      await io.persist(body())
      return { ...normalized }
    },
    /**
     * Mark every decision that has not been seen by the person as reviewed.
     *
     * @param key - Workspace key.
     * @param at - When they were shown.
     * @returns How many decisions that changed.
     */
    async reviewDecisions(key, at = Date.now()) {
      await load()
      assertWritable()
      const target = record(key)
      let changed = 0
      for (const entry of target.decisions) {
        if (entry.reviewedAt !== null) continue
        entry.reviewedAt = at
        changed += 1
      }
      if (changed > 0) await io.persist(body())
      return changed
    },
    /** The workspace's ledger, oldest first. */
    relays(key, limit) {
      const entries = record(key).relays
      return limit === undefined ? [...entries] : entries.slice(-limit)
    },
    /** Every workspace record, for boot recovery. */
    entries() {
      return [...workspaces.entries()].map(([key, value]) => [key, { ...value, relays: [...value.relays] }])
    },
    /**
     * Replace the parts of one workspace's configuration the panel sent.
     *
     * @param key - Workspace key.
     * @param patch - Validated patch from {@link readConfigPatch}.
     */
    async setConfig(key, patch) {
      await load()
      assertWritable()
      const target = record(key)
      if (patch.hub !== undefined) target.hub = patch.hub
      if (patch.settings !== undefined) {
        // The patch touches the keys it names and leaves the others alone, so a panel
        // that only switches the routing cannot drop a limit set earlier; a null value
        // clears the workspace's own key, restoring the deployment default.
        for (const [name, value] of Object.entries(patch.settings)) {
          if (value === null) delete target.settings[name]
          else target.settings[name] = value
        }
      }
      await io.persist(body())
      return { hub: target.hub, settings: { ...target.settings } }
    },
    /**
     * Record one relay that was delivered.
     *
     * @param key - Workspace key.
     * @param entry - Ledger entry.
     */
    async appendRelay(key, entry) {
      await load()
      assertWritable()
      const target = record(key)
      target.relays.push(entry)
      if (target.relays.length > MAX_RELAYS) target.relays.splice(0, target.relays.length - MAX_RELAYS)
      await io.persist(body())
      return entry
    },
    /**
     * Update one recorded relay in place.
     *
     * @param key - Workspace key.
     * @param relayId - Relay to update.
     * @param patch - Fields to merge into the entry.
     */
    async updateRelay(key, relayId, patch) {
      await load()
      assertWritable()
      const target = record(key)
      const index = target.relays.findIndex((entry) => entry.relayId === relayId)
      if (index < 0) return null
      target.relays[index] = { ...target.relays[index], ...patch }
      await io.persist(body())
      return target.relays[index]
    },
  }
}
