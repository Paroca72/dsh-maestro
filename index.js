/**
 * Maestro — bundle entry (Host half).
 *
 * The bundle owns long-lived features for a session and composes them here. Each
 * feature keeps its own module under `lib/`, its own durable store and its own
 * routes; this file owns only what the Loader needs — the row name, the hard
 * dependencies, the shared config schema — and hands the normalized config to
 * each feature.
 *
 * Ownership split: a feature owns its per-session state and its storage; the
 * sandbox-policy service remains the owner of enforcement, and the session store
 * remains the owner of sessions.
 *
 * @module dsh-maestro
 */
import { isAbsolute } from 'node:path'
import { applyDirectories } from './lib/directories.js'
import { applyRelay } from './lib/relay.js'

/** Loader row name; the patch inserts this plugin under the same id. */
export const name = 'maestro-session-directories'

/** Hard dependencies: without any of them this plugin has nothing to do. */
export const inject = ['webServer', 'sandboxPolicy', 'systemPrompt', 'sessions', 'agents', 'workingDirectory']

const DEFAULT_CONFIG = {
  /** Upper bound of extra directories per session. */
  maxDirectories: 16,
  /** Whether the model is told about the session's extra directories. */
  announceToModel: true,
  /** Absolute path of the JSON store; omitted uses `$DSH_HOME/maestro/session-directories.json`. */
  storePath: null,
  /** Relay deployment default: most hops one chain may take. */
  relayMaxHops: 3,
  /** Relay deployment default: most relays in flight per workspace. */
  relayMaxInFlight: 4,
  /** Relay deployment default: how long one `ask_session` waits, in milliseconds. */
  relayAskTimeoutMs: 120000,
  /** Whether the model is told which sessions share this one's workspace. */
  announcePeersToModel: true,
  /** Absolute path of the relay ledger; omitted uses `$DSH_HOME/maestro/workspace-relay.json`. */
  relayStorePath: null,
  /**
   * Whether the relay is routed through the workspace's hub. Closed by default: a
   * session may address the hub, and the hub may address anyone, while a relay
   * between two members is refused. `false` reopens the peer-to-peer mesh.
   */
  relayHubOnly: true,
  /**
   * Whether work in a workspace needs a plan the person approved. On by default:
   * the hub files the plan with `relay_plan`, the person approves or refuses it in
   * the relay panel, and until then every relay the hub sends is refused. `false`
   * lets the hub relay without asking first.
   */
  relayPlanGate: true,
  /**
   * How far a sibling session may go on its own initiative. `strict` (the default) means
   * a member does what the hub asked and nothing else; `balanced` lets it ask the hub
   * questions and take the light decisions of its own work; `free` lets it start work of
   * its own. The relay panel overrides it for one workspace.
   */
  relayObedience: 'strict',
  /**
   * Where a plan is shown when the person is asked to approve it: in the card of the
   * conversation (the default, which is where they already are) or in the side panel.
   */
  relayPlanCard: 'chat',
  /**
   * Whether the plan card starts with Approve already chosen. On by default: authorizing
   * the work is one Submit. `false` makes the person choose first, which is the deliberate
   * click the gate had before this existed.
   */
  relayPlanPreselect: true,
}

/**
 * Normalize the row's `config`, rejecting unknown keys and out-of-range values.
 *
 * @param value - Raw config from the patch row.
 * @returns The complete configuration.
 */
function normalizeConfig(value) {
  const raw = value === undefined || value === null ? {} : value
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('config must be a mapping')
  }
  const known = new Set(Object.keys(DEFAULT_CONFIG))
  for (const key of Object.keys(raw)) {
    if (!known.has(key)) throw new Error(`unknown config key "${key}"`)
  }
  const config = { ...DEFAULT_CONFIG }
  if (raw.maxDirectories !== undefined && raw.maxDirectories !== null) {
    if (!Number.isInteger(raw.maxDirectories) || raw.maxDirectories < 1 || raw.maxDirectories > 64) {
      throw new Error('maxDirectories must be an integer from 1 to 64')
    }
    config.maxDirectories = raw.maxDirectories
  }
  if (raw.announceToModel !== undefined && raw.announceToModel !== null) {
    if (typeof raw.announceToModel !== 'boolean') throw new Error('announceToModel must be a boolean')
    config.announceToModel = raw.announceToModel
  }
  if (raw.storePath !== undefined && raw.storePath !== null) {
    if (typeof raw.storePath !== 'string' || !isAbsolute(raw.storePath)) {
      throw new Error('storePath must be an absolute path')
    }
    config.storePath = raw.storePath
  }
  const ranges = {
    relayMaxHops: [1, 8],
    relayMaxInFlight: [1, 16],
    relayAskTimeoutMs: [5_000, 600_000],
  }
  for (const [key, [min, max]] of Object.entries(ranges)) {
    if (raw[key] === undefined || raw[key] === null) continue
    if (!Number.isInteger(raw[key]) || raw[key] < min || raw[key] > max) {
      throw new Error(`${key} must be an integer from ${min} to ${max}`)
    }
    config[key] = raw[key]
  }
  if (raw.relayStorePath !== undefined && raw.relayStorePath !== null) {
    if (typeof raw.relayStorePath !== 'string' || !isAbsolute(raw.relayStorePath)) {
      throw new Error('relayStorePath must be an absolute path')
    }
    config.relayStorePath = raw.relayStorePath
  }
  if (raw.relayHubOnly !== undefined && raw.relayHubOnly !== null) {
    if (typeof raw.relayHubOnly !== 'boolean') throw new Error('relayHubOnly must be a boolean')
    config.relayHubOnly = raw.relayHubOnly
  }
  if (raw.relayPlanGate !== undefined && raw.relayPlanGate !== null) {
    if (typeof raw.relayPlanGate !== 'boolean') throw new Error('relayPlanGate must be a boolean')
    config.relayPlanGate = raw.relayPlanGate
  }
  if (raw.relayObedience !== undefined && raw.relayObedience !== null) {
    if (!['strict', 'balanced', 'free'].includes(raw.relayObedience)) {
      throw new Error('relayObedience must be strict, balanced or free')
    }
    config.relayObedience = raw.relayObedience
  }
  if (raw.relayPlanCard !== undefined && raw.relayPlanCard !== null) {
    if (!['chat', 'sidebar'].includes(raw.relayPlanCard)) {
      throw new Error('relayPlanCard must be chat or sidebar')
    }
    config.relayPlanCard = raw.relayPlanCard
  }
  if (raw.relayPlanPreselect !== undefined && raw.relayPlanPreselect !== null) {
    if (typeof raw.relayPlanPreselect !== 'boolean') throw new Error('relayPlanPreselect must be a boolean')
    config.relayPlanPreselect = raw.relayPlanPreselect
  }
  return config
}

/** Cordis accepts a Standard Schema; this hand-written one needs no dependency. */
export const Config = {
  '~standard': {
    version: 1,
    vendor: 'maestro-session-directories',
    validate(value) {
      try {
        return { value: normalizeConfig(value) }
      } catch (error) {
        return { issues: [{ message: error instanceof Error ? error.message : String(error) }] }
      }
    },
  },
}

/**
 * Plugin entry: compose the bundle's features.
 *
 * @param ctx - Plugin context.
 * @param rawConfig - Row config, validated by {@link Config} and normalized again here.
 */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  applyDirectories(ctx, config)
  applyRelay(ctx, config)
}
