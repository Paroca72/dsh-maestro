/**
 * Helpers every Maestro host feature shares (Host half).
 *
 * Nothing here owns plugin behaviour: request failures, logging, the bounded
 * JSON body, session-id validation, and the DSH home directory are the same
 * whatever the bundle is doing, so they live in one place instead of being
 * copied into each feature module.
 *
 * @module @local/maestro/lib/shared
 */
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** Request body bound; the Client half never sends more than a path list. */
export const MAX_BODY_BYTES = 64 * 1024

/** Session ids the routes accept; the branded id is `session-<uuid>`-shaped. */
const SESSION_ID = /^[A-Za-z0-9._-]{1,128}$/

/** One request failure with the HTTP status the route answers with. */
export class RequestError extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}

/** Message of an unknown thrown value. */
export function message(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Log through the framework's logger when it is there, staying silent otherwise.
 *
 * @param ctx - Plugin context.
 * @param text - What happened.
 * @param tag - Log tag; defaults to the bundle's loader-row name.
 */
export function warn(ctx, text, tag = 'maestro-session-directories') {
  try {
    const logger = ctx.logger
    if (logger !== undefined && typeof logger.warn === 'function') {
      logger.warn(`[${tag}] ${text}`)
      return
    }
  } catch {
    // A logging failure must never fail the operation it describes.
  }
  console.warn(`[${tag}] ${text}`)
}

/** Answer one route request. */
export function send(res, status, body) {
  const payload = JSON.stringify(body)
  if (res.headersSent === true) {
    res.destroy?.()
    return
  }
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

/** Read and parse a bounded JSON request body. */
export async function readJsonBody(req) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.length
    if (total > MAX_BODY_BYTES) throw new RequestError(413, 'too-large', 'request body too large')
    chunks.push(buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim() === '') return {}
  try {
    return JSON.parse(text)
  } catch {
    throw new RequestError(400, 'bad-request', 'request body is not valid JSON')
  }
}

/** Validate the session id a request names. */
export function sessionIdOf(value) {
  if (typeof value !== 'string' || !SESSION_ID.test(value)) {
    throw new RequestError(400, 'bad-session', 'a valid sessionId is required')
  }
  return value
}

/** The DSH home directory: `DSH_HOME` when set, otherwise `~/.dsh`. */
export function dshHomeDir() {
  return process.env.DSH_HOME !== undefined && process.env.DSH_HOME !== ''
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
}

/**
 * Read one Harness service that this composition may not mount.
 *
 * The bundle keeps its hard dependencies small, so every optional seam is read
 * through here and its absence degrades one capability instead of refusing to
 * load the plugin.
 *
 * @param ctx - Plugin context.
 * @param name - Service name.
 * @returns The service, or `undefined` when it is absent.
 */
export function optional(ctx, name) {
  try {
    return typeof ctx.get === 'function' ? ctx.get(name) : undefined
  } catch {
    return undefined
  }
}

/**
 * One durable JSON file with the failure semantics both features rely on.
 *
 * Loading is lazy and memoized; a file that cannot be read or parsed is reported
 * through {@link problem} instead of being overwritten, so a bad file is never
 * destroyed by the program that failed to understand it. Writes are serialized and
 * land through a temporary file plus rename, so a reader never sees a half-written
 * file.
 *
 * The schema stays with the feature: this layer owns bytes and failure state only.
 *
 * @param file - Absolute path of the JSON file.
 * @returns The file handle.
 */
export function createJsonFile(file) {
  let loading = null
  let problem = null
  let queue = Promise.resolve()

  /** Read and parse the file once; `null` reports absent or unusable. */
  async function read() {
    let text
    try {
      text = await readFile(file, 'utf8')
    } catch (error) {
      if (error !== null && typeof error === 'object' && error.code === 'ENOENT') return null
      problem = `cannot read ${file}: ${message(error)}`
      return null
    }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      problem = `${file} is not valid JSON: ${message(error)}`
      return null
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      problem = `${file}: top-level value must be an object`
      return null
    }
    return parsed
  }

  /** Replace the file's contents through a temporary file and a rename. */
  async function write(body) {
    await mkdir(dirname(file), { recursive: true })
    const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
    const handle = await open(temporary, 'w')
    try {
      await handle.writeFile(`${JSON.stringify(body, null, 2)}\n`, 'utf8')
      await handle.sync()
    } catch (error) {
      await handle.close().catch(() => {})
      await unlink(temporary).catch(() => {})
      throw error
    }
    await handle.close()
    try {
      await rename(temporary, file)
    } catch (error) {
      await unlink(temporary).catch(() => {})
      throw error
    }
  }

  return {
    /** Load once; every caller awaits the same promise. */
    load() {
      loading ??= read()
      return loading
    },
    /** Write one body, queued behind the writes already accepted. */
    async persist(body) {
      queue = queue.then(() => write(body), () => write(body))
      await queue
    },
    /** Why this file must not be trusted, or `null`. */
    problem() {
      return problem
    },
    /** Record a schema-level refusal; the first one wins. */
    condemn(reason) {
      problem ??= reason
    },
    /** Whether the file still accepts writes. */
    writable() {
      return problem === null
    },
  }
}
