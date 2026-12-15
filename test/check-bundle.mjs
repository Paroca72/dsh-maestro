/**
 * Structural check of the Maestro bundle.
 *
 * Proves what the Loader and the plugin market read before anything runs: the
 * manifest, the locale resources, the loader patch, the detail document, the
 * icon, the Client half's declared id and slots, and that every relative import
 * a Host module declares actually resolves.
 *
 * Usage: node test/check-bundle.mjs [bundle-root] [js-yaml-entry]
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = process.argv[2] ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/**
 * Locate a YAML parser for the loader patch.
 *
 * The bundle has no dependencies of its own, so the parser comes from the DSH
 * installation this repository is developed against. Either shape is accepted:
 * the `yaml` package exports `parse`, `js-yaml` exports `load`.
 *
 * @returns Absolute path of an importable module with a YAML reader.
 */
function findYaml() {
  const candidates = []
  if (process.env.MAESTRO_YAML) candidates.push(process.env.MAESTRO_YAML)
  const home = process.env.DSH_HOME !== undefined && process.env.DSH_HOME !== ''
    ? process.env.DSH_HOME
    : path.join(os.homedir(), '.dsh')
  const shops = []
  try {
    for (const entry of fs.readdirSync(path.join(home, 'profiles'), { withFileTypes: true })) {
      if (entry.isDirectory()) shops.push(path.join(home, 'profiles', entry.name, 'node_modules'))
    }
  } catch {
    // No profiles directory: the explicit candidates below still apply.
  }
  shops.push(path.join(root, 'node_modules'))
  for (const shop of shops) {
    candidates.push(
      path.join(shop, 'yaml', 'dist', 'index.js'),
      path.join(shop, 'yaml', 'index.js'),
      path.join(shop, 'js-yaml', 'index.js'),
      path.join(shop, 'js-yaml', 'dist', 'js-yaml.mjs'),
    )
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate
  }
  throw new Error('no YAML parser found; set MAESTRO_YAML to an importable module')
}

const yamlPath = process.argv[3] ?? findYaml()
// A CommonJS module exposes its API on the default export, an ESM build on the
// namespace itself, so both shapes are accepted here.
const yamlModule = await import(pathToFileURL(yamlPath).href)
const YAML = typeof yamlModule.parse === 'function' || typeof yamlModule.load === 'function'
  ? yamlModule
  : yamlModule.default
const parseYaml = typeof YAML?.parse === 'function' ? YAML.parse : YAML?.load
if (typeof parseYaml !== 'function') throw new Error('YAML parser at ' + yamlPath + ' exposes no parse()/load()')

let failed = 0
async function ok(label, fn) {
  try {
    await fn()
    console.log('OK   ' + label)
  } catch (error) {
    failed += 1
    console.log('FAIL ' + label + ' :: ' + (error?.message ?? String(error)))
  }
}

const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))

await ok('package.json', () => {
  if (manifest.name !== 'dsh-maestro') throw new Error('unexpected package name')
  if (manifest.dsh?.bundle?.patch !== './cordis.patch.yml') throw new Error('missing bundle patch')
  if (manifest.dsh?.client?.platform !== 'web') throw new Error('missing client platform')
  if (manifest.icon !== './icon.svg') throw new Error('missing top-level icon')
  const required = ['index.js', 'client.js', 'cordis.patch.yml']
  for (const file of required) {
    if (!manifest.files.includes(file)) throw new Error('files[] lacks ' + file)
  }
  if (!manifest.files.includes('docs')) throw new Error('files[] lacks docs')
  // The host half is split into modules; shipping the manifest without them
  // would install a package that cannot load.
  if (!manifest.files.includes('lib')) throw new Error('files[] lacks lib')
  for (const excluded of ['!docs/aegis', '!test']) {
    if (!manifest.files.includes(excluded)) throw new Error('files[] lacks ' + excluded)
  }
  for (const [key, target] of Object.entries(manifest.exports)) {
    if (target.includes('*')) {
      const prefix = path.join(root, target.slice(0, target.indexOf('*')))
      if (!fs.existsSync(prefix)) throw new Error('wildcard export ' + key + ' -> ' + target + ' has no directory')
      continue
    }
    if (!fs.existsSync(path.join(root, target))) {
      throw new Error('export ' + key + ' -> ' + target + ' does not resolve')
    }
  }
})

await ok('locale/en.json', () => {
  const locale = JSON.parse(fs.readFileSync(path.join(root, 'locale', 'en.json'), 'utf8'))
  if (typeof locale.meta?.title !== 'string' || locale.meta.title === '') throw new Error('meta.title missing')
  if (typeof locale.meta?.description !== 'string' || locale.meta.description.length < 80) throw new Error('meta.description too thin')
  if (locale.meta.detail !== 'docs/DETAIL.md') throw new Error('meta.detail mismatch')
  if (!fs.existsSync(path.join(root, locale.meta.detail))) throw new Error('meta.detail target missing')
})

await ok('cordis.patch.yml', () => {
  const parsed = parseYaml(fs.readFileSync(path.join(root, 'cordis.patch.yml'), 'utf8'))
  const row = parsed?.[0]?.insert?.[0]
  if (row?.id !== 'maestro-session-directories') throw new Error('unexpected row id: ' + JSON.stringify(row))
  if (row?.name !== 'dsh-maestro') throw new Error('row name must match the package: ' + JSON.stringify(row))
})

await ok('client bundle id matches package', () => {
  const client = fs.readFileSync(path.join(root, 'client.js'), 'utf8')
  if (!client.includes("id: 'dsh-maestro'")) throw new Error('client.js registers another id')
  if (!client.includes("inject: ['slots']")) throw new Error('client plugin does not inject slots')
  for (const slot of ['conversation.input.left', 'shell.overlay']) {
    if (!client.includes(slot)) throw new Error('client.js never uses ' + slot)
  }
  if (/@deepseek-ai\/dsh-client-ui-/.test(client)) throw new Error('client.js imports a Harness Client package')
  // The relay panel must reach the workspace context menu, and it must WAIT for
  // that service: reading it once drops the entry whenever this half applies
  // first, which is what happened on a cold start.
  if (!client.includes("ctx.inject(['contextMenus']")) {
    throw new Error('client.js never waits for the context-menu service')
  }
  if (client.includes("ctx.get('contextMenus')")) {
    throw new Error('client.js still reads the context-menu service once instead of waiting for it')
  }
  if (!client.includes("id: 'maestro.relay.open'")) throw new Error('client.js never registers the relay menu entry')
  if (!client.includes('maestro-relay-panel')) throw new Error('client.js never registers the relay panel')
  if (!(manifest.dsh?.client?.inject ?? []).includes('@deepseek-ai/dsh-client-ui-context-menu')) {
    throw new Error('dsh.client.inject lacks the context-menu module')
  }
})

await ok('the development probe route is gone', () => {
  for (const module of ['index.js', 'client.js', 'lib/relay.js']) {
    const text = fs.readFileSync(path.join(root, module), 'utf8')
    if (text.includes('/maestro/relay/probe')) throw new Error(module + ' still ships the development probe route')
  }
})

await ok('the relay fan-out is declared concurrency-safe', () => {
  // The Harness dispatches sibling tool calls together only when the definition
  // opts in; without this the relay is serialized one call per step, whatever the
  // model sends. The declaration covers every definition by construction.
  const relay = fs.readFileSync(path.join(root, 'lib', 'relay.js'), 'utf8')
  if (!relay.includes('isConcurrencySafe: () => true')) {
    throw new Error('lib/relay.js never declares its tools safe to run beside a sibling call')
  }
  const names = [...relay.matchAll(/^  (peers|tell|ask|askMany|changes|plan|decision): '/gm)].map((match) => match[1])
  if (names.join(',') !== 'peers,tell,ask,askMany,changes,plan,decision') {
    throw new Error('TOOLS no longer declares the seven relay tools in order: ' + names.join(','))
  }
  const definitions = (relay.match(/^      name: TOOLS\./gm) ?? []).length
  if (definitions !== names.length) {
    throw new Error('a relay tool definition is not covered by a TOOLS name: ' + definitions + ' definitions')
  }
})

await ok("a plan runs only on the person's authorization", () => {
  const relay = fs.readFileSync(path.join(root, 'lib', 'relay.js'), 'utf8')
  if (!relay.includes("export const PLAN_ROUTE = '/maestro/relay/plan'")) {
    throw new Error('lib/relay.js no longer serves the plan route')
  }
  const at = relay.indexOf('name: TOOLS.plan')
  if (at < 0) throw new Error('the plan tool is gone')
  // The definition list ends at its own closing bracket: the routes below legitimately
  // name the decisions, the tool must not.
  const end = relay.indexOf('\n  ]\n', at)
  const tool = relay.slice(at, end < 0 ? relay.length : end)
  // The hub records the authorization the person gave it in the conversation, and may
  // close a plan; it may never refuse one on their behalf, and a decision about the plan
  // still comes from the panel route.
  if (!tool.includes("'approve'") || !tool.includes("'close'")) {
    throw new Error('the plan tool lost the actions the hub holds')
  }
  if (tool.includes("'reject'")) throw new Error('the plan tool may refuse a plan on the person\'s behalf')
  if (!relay.includes("reason: 'plan-no-answer'")) {
    throw new Error('an approval is no longer anchored on the person having spoken')
  }
  const client = fs.readFileSync(path.join(root, 'client.js'), 'utf8')
  if (!client.includes('RELAY_PLAN')) throw new Error('the panel does not read the plan route')
  if (!client.includes('relayDecide') || !client.includes("planAction('approve'")) {
    throw new Error('the panel cannot decide on a plan')
  }
})

await ok('a filed plan is reviewed in the conversation', () => {
  const relay = fs.readFileSync(path.join(root, 'lib', 'relay.js'), 'utf8')
  if (!relay.includes("kind: 'plan-review'")) throw new Error('the plan review card is gone')
  if (!relay.includes("const PLAN_REVIEW_ID = 'relay-plan-review'")) {
    throw new Error('the review question lost its id')
  }
  if (!relay.includes("decidedBy: 'review'")) throw new Error('a decision from the card is no longer recorded as one')
  // The approve option carries the marker the platform reads as "preselect this", and the
  // verdict is read through that marker so either label approves.
  if (!relay.includes("const PRESELECTED_SUFFIX = ' (Recommended)'")) {
    throw new Error('the approve option is no longer preselected')
  }
  if (!relay.includes('settings.planPreselect === false ? strings.approve')) {
    throw new Error('the approve option no longer carries the marker, or ignores the switch')
  }
  if (!relay.includes('const approved = bare(chosen) === strings.approve')) {
    throw new Error('the verdict is read without stripping the marker')
  }
  // The card is answered while the tool call waits — the platform's own shape for a
  // review — so filing a plan must await it, and the wait belongs to the call's signal.
  const at = relay.indexOf('name: TOOLS.plan')
  const end = relay.indexOf('\n  ]\n', at)
  const tool = relay.slice(at, end < 0 ? relay.length : end)
  if (!tool.includes('await askPlanReview(ctx, deps, key, plan, exec)')) {
    throw new Error('filing a plan no longer waits for the review card')
  }
  // The bar that showed the plan above the composer is retired: the card replaced it.
  const client = fs.readFileSync(path.join(root, 'client.js'), 'utf8')
  if (client.includes('maestro-planbar')) throw new Error('the retired plan bar is back in the client')
})

await ok('a successful save closes the relay window', () => {
  const client = fs.readFileSync(path.join(root, 'client.js'), 'utf8')
  const at = client.indexOf('async function save()')
  if (at < 0) throw new Error('client.js has no save action for the relay configuration')
  // The window is a dialog with one job, so the write must also dismiss it: it used
  // to stay open on a confirmation line the person had to close by hand.
  const end = client.indexOf('\n          }\n', at)
  const body = client.slice(at, end < 0 ? client.length : end)
  if (!body.includes('relayOpen(null)')) throw new Error('a successful save leaves the window open')
})

await ok('the relay window keeps its sections apart', () => {
  const client = fs.readFileSync(path.join(root, 'client.js'), 'utf8')
  // Deciding, choosing the hub, reading the traffic and the switches shared one
  // scroll: the plan's own text then made the whole window unreadable.
  for (const tab of ['relay.tab.sessions', 'relay.tab.relays', 'relay.tab.settings']) {
    if (!client.includes(tab)) throw new Error('client.js lost the ' + tab + ' section')
  }
  if (!client.includes("className: 'maestro-tabs'")) throw new Error('the relay window has no sections row')
  if (!client.includes('tabPanel')) throw new Error('the window renders one body for every section')
  // The directories window owns `.maestro-panel`, and it is positioned `fixed`: reusing
  // the name in the relay window takes its children out of the dialog's flow, which
  // collapses the dialog and lets the plan paint outside it. So only one window may
  // claim that class, and the relay window is not it.
  const fixedPanel = (client.match(/className: 'maestro-panel'/g) ?? []).length
  if (fixedPanel !== 1) throw new Error('the fixed panel class is claimed ' + fixedPanel + ' times, expected 1')
  if (!client.includes("className: 'maestro-relay-pane'")) throw new Error('the relay window has no section container of its own')
  // The order of the sections is the person's, and it is the order they open in.
  const tabsAt = client.indexOf('const TABS = [')
  const order = [...client.slice(tabsAt, client.indexOf(']', tabsAt)).matchAll(/id: '([a-z]+)'/g)].map((match) => match[1])
  if (order.join(',') !== 'sessions,settings,plan,relays') {
    throw new Error('the sections are in another order: ' + order.join(','))
  }
  if (!client.includes("const [tab, setTab] = React.useState('sessions')")) {
    throw new Error('the window does not open on its first section')
  }
  // The context menu names the plugin, not what it does: the entry is one word.
  const menuLabels = [...client.matchAll(/'relay\.menu': '([^']*)'/g)].map((match) => match[1])
  if (menuLabels.length !== 2 || menuLabels.some((label) => label !== 'Maestro')) {
    throw new Error('the context-menu label is not the plugin name: ' + JSON.stringify(menuLabels))
  }
  // The plan is a decision first and a document second: the request folds, and a
  // step is a row that opens instead of a paragraph handed to the person.
  if (!client.includes('maestro-request-text')) throw new Error('the plan request is no longer folded')
  if (!client.includes('relay.planShowRequest')) throw new Error('the folded request cannot be unfolded')
  if (!client.includes("className: 'maestro-step'")) throw new Error('plan steps are no longer rows that open')
  if (client.includes('maestro-plan-steps')) throw new Error('the plan is a wall of steps again')
})

await ok('the relay window translates the same keys in both languages', () => {
  const client = fs.readFileSync(path.join(root, 'client.js'), 'utf8')
  const start = client.indexOf('const RELAY_DICTS')
  const english = client.indexOf('en: {', start)
  const italian = client.indexOf('it: {', start)
  if (start < 0 || english < 0 || italian < 0) throw new Error('the relay dictionaries are gone')
  // Both blocks are written with the same indentation, which is what lets this read
  // them without evaluating the client half.
  const keys = (text) => [...text.matchAll(/^ {8}'([^']+)':/gm)].map((match) => match[1])
  const en = keys(client.slice(english, italian))
  const it = keys(client.slice(italian, client.indexOf('\n    }', italian)))
  if (en.length === 0) throw new Error('the English block declares no key')
  for (const key of en) {
    if (!it.includes(key)) throw new Error('the Italian block is missing ' + key)
  }
  for (const key of it) {
    if (!en.includes(key)) throw new Error('the English block is missing ' + key)
  }
})

await ok('the cards the plugin writes follow the conversation language', () => {
  const cards = fs.readFileSync(path.join(root, 'lib', 'relay-cards.js'), 'utf8')
  for (const block of ['  en: {', '  it: {']) {
    if (!cards.includes(block)) throw new Error('lib/relay-cards.js has no ' + block.trim() + ' block')
  }
  const relay = fs.readFileSync(path.join(root, 'lib', 'relay.js'), 'utf8')
  if (!relay.includes("from './relay-cards.js'")) throw new Error('the relay never reads the card strings')
  if (!relay.includes('cardLanguage(')) throw new Error('the relay never resolves a card language')
  // The heading of a review card is the plugin's own prose, and an English literal here is
  // exactly the defect this module exists to end.
  for (const gone of ['The work needed ', 'Everything is fine', 'Why it comes up: ']) {
    if (relay.includes(gone)) throw new Error('lib/relay.js still hardcodes card text: ' + gone)
  }
})

await ok('the panel offers the initiative level as a choice', () => {
  const client = fs.readFileSync(path.join(root, 'client.js'), 'utf8')
  // A combo, not a switch: the levels are three, and the person picks one of them.
  if (!client.includes("className: 'maestro-select'")) throw new Error('the panel has no level control')
  for (const level of ['relay.obedience.strict', 'relay.obedience.balanced', 'relay.obedience.free']) {
    if (!client.includes(level)) throw new Error('the panel does not offer ' + level)
  }
  if (!client.includes('obedience: view.obedience')) throw new Error('the level is never saved')
  // And the same for where the plan is read: a choice of two, saved with the rest.
  for (const option of ['relay.planCard.chat', 'relay.planCard.sidebar']) {
    if (!client.includes(option)) throw new Error('the panel does not offer ' + option)
  }
  if (!client.includes('planCard: view.planCard')) throw new Error('the plan card choice is never saved')
  if (!client.includes("translate('relay.planPreselect')")) throw new Error('the panel does not offer the preselection')
  if (!client.includes('planPreselect: view.planPreselect === true')) throw new Error('the preselection is never saved')
})

await ok('icon.svg', () => {
  const file = path.join(root, 'icon.svg')
  const svg = fs.readFileSync(file, 'utf8')
  if (!svg.includes('viewBox="0 0 36 36"')) throw new Error('unexpected viewBox')
  for (const bad of ['<script', '<style', '<image', 'foreignObject', '<animate']) {
    if (svg.includes(bad)) throw new Error('forbidden construct ' + bad)
  }
  if (fs.statSync(file).size > 256 * 1024) throw new Error('icon over 256 KiB')
})

await ok('docs/DETAIL.md and preview.svg', () => {
  const detailPath = path.join(root, 'docs', 'DETAIL.md')
  const lines = fs.readFileSync(detailPath, 'utf8').trim().split(/\r?\n/)
  if (lines.length !== 1) throw new Error('detail document must be exactly one image line')
  if (!/^!\[.+\]\(preview\.svg\)$/.test(lines[0])) throw new Error('detail line is not the image: ' + lines[0])
  const previewPath = path.join(root, 'docs', 'preview.svg')
  const preview = fs.readFileSync(previewPath, 'utf8')
  if (!preview.includes('viewBox="0 0 640 300"')) throw new Error('unexpected preview viewBox')
  // The SVG namespace is the only allowed absolute URL; everything else must be self-contained.
  const withoutNamespace = preview.replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, '')
  for (const bad of ['<script', '<style', '<image', 'foreignObject', '<text', '<animate', 'http://', 'https://']) {
    if (withoutNamespace.includes(bad)) throw new Error('forbidden construct ' + bad)
  }
  if (fs.statSync(previewPath).size > 1024 * 1024) throw new Error('preview over 1 MiB')
  for (const id of ['maestro-folder']) {
    if (!preview.includes('id="' + id + '"')) throw new Error('preview missing id ' + id)
  }
})

await ok('every relative Host import resolves', () => {
  /** Every Host module the bundle ships, including nested feature modules. */
  const modules = ['index.js']
  const lib = path.join(root, 'lib')
  if (fs.existsSync(lib)) {
    for (const entry of fs.readdirSync(lib, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.js')) modules.push(path.join('lib', entry.name))
    }
  }
  let seen = 0
  for (const module of modules) {
    const text = fs.readFileSync(path.join(root, module), 'utf8')
    for (const match of text.matchAll(/(?:from|import)\s*\(?\s*'(\.\.?\/[^']+)'/g)) {
      const target = path.resolve(root, path.dirname(module), match[1])
      if (!fs.existsSync(target)) throw new Error(module + ' imports missing ' + match[1])
      seen += 1
    }
  }
  if (seen === 0) throw new Error('no relative import found; the check proved nothing')
})

await ok('index.js loads and validates its Config', async () => {
  const module = await import(pathToFileURL(path.join(root, 'index.js')).href)
  if (typeof module.apply !== 'function') throw new Error('apply export missing')
  if (module.name !== 'maestro-session-directories') throw new Error('unexpected plugin name')
  for (const service of ['webServer', 'sandboxPolicy', 'systemPrompt', 'sessions', 'agents']) {
    if (!module.inject.includes(service)) throw new Error('inject lacks ' + service)
  }
  const standard = module.Config?.['~standard']
  if (standard === undefined) throw new Error('Config is not a Standard Schema')
  const good = standard.validate({ maxDirectories: 4, announceToModel: false })
  if (good.value?.maxDirectories !== 4 || good.value?.announceToModel !== false) {
    throw new Error('valid config rejected: ' + JSON.stringify(good))
  }
  if (good.value.storePath !== null) throw new Error('storePath default lost')
  for (const bad of [{ nope: true }, { maxDirectories: 0 }, { maxDirectories: 99 }, { announceToModel: 'yes' }, { storePath: 'relative' }, { relayHubOnly: 'no' }, { relayPlanGate: 'no' }, { relayObedience: 'sometimes' }, { relayPlanCard: 'panel' }, { relayPlanPreselect: 'yes' }]) {
    if (standard.validate(bad).issues === undefined) throw new Error('config accepted: ' + JSON.stringify(bad))
  }
  if (standard.validate(undefined).value?.maxDirectories !== 16) throw new Error('empty config default lost')
  // The relay routing is closed unless the deployment opens it: the safe default is
  // the one nobody had to configure.
  if (standard.validate(undefined).value?.relayHubOnly !== true) throw new Error('the routing default is not closed')
  if (standard.validate({ relayHubOnly: false }).value?.relayHubOnly !== false) {
    throw new Error('an opened routing was rejected: ' + JSON.stringify(standard.validate({ relayHubOnly: false })))
  }
  // Work needs a plan the person approved unless the deployment says otherwise: the
  // default nobody had to configure is the one that consults them.
  if (standard.validate(undefined).value?.relayPlanGate !== true) throw new Error('the planning gate is off by default')
  if (standard.validate({ relayPlanGate: false }).value?.relayPlanGate !== false) {
    throw new Error('a workspace that turns the gate off was rejected')
  }
  // The default level is the strict one: the person asked for the most, and the least
  // initiative is what a workspace gets when nobody configured anything.
  if (standard.validate(undefined).value?.relayObedience !== 'strict') {
    throw new Error('the initiative level does not default to the strict one')
  }
  if (standard.validate({ relayObedience: 'free' }).value?.relayObedience !== 'free') {
    throw new Error('a workspace that loosens the level was rejected')
  }
  // The plan is read where the person answers by default: in the card of the conversation.
  if (standard.validate(undefined).value?.relayPlanCard !== 'chat') {
    throw new Error('the plan card does not default to the conversation')
  }
  if (standard.validate({ relayPlanCard: 'sidebar' }).value?.relayPlanCard !== 'sidebar') {
    throw new Error('a workspace that asks for the side panel was rejected')
  }
  // The plan card is preselected by default, and the person can ask for the deliberate click.
  if (standard.validate(undefined).value?.relayPlanPreselect !== true) {
    throw new Error('the plan card does not start preselected')
  }
  if (standard.validate({ relayPlanPreselect: false }).value?.relayPlanPreselect !== false) {
    throw new Error('a workspace that asks for the deliberate click was rejected')
  }
})

await ok('the hub choice is one line per session', () => {
  // The panel listed every session with the radio on a line of its own, then repeated
  // the word under it. The choice is a property of the session, so it belongs in the
  // row: the radio at the start, the marker beside the title of the one that is the
  // hub, and a tint so the chosen row reads as chosen at a glance.
  const client = fs.readFileSync(path.join(root, 'client.js'), 'utf8')
  const head = client.indexOf("className: 'maestro-peer-head'")
  if (head < 0) throw new Error('the session row lost its one-line head')
  const radio = client.indexOf("className: 'maestro-peer-radio'", head)
  const title = client.indexOf("className: 'maestro-peer-title'", head)
  if (radio < 0 || title < 0 || radio > title) {
    throw new Error('the hub radio no longer comes before the session title')
  }
  if (!/: \x60maestro-peer\$\{isHub \? ' is-hub' : ''\}\x60/.test(client)) {
    throw new Error('the row that is the hub is no longer marked as one')
  }
  if (!client.includes("className: 'maestro-peer-marker'")) {
    throw new Error('the hub marker beside the title is gone')
  }
  if (!/maestro-peer\.is-hub \{[^}]*background: color-mix/.test(client)) {
    throw new Error('the hub row no longer carries its own background')
  }
  if (/h\('label', \{ key: 'hub', className: 'maestro-peer-hub' \}/.test(client)) {
    throw new Error('the second line under the session still repeats the hub choice')
  }
})

await ok('release metadata', () => {
  // The version lives in exactly one place, and the changelog records it. A
  // release that forgets either half fails here instead of shipping.
  const changelogPath = path.join(root, 'CHANGELOG.md')
  if (!fs.existsSync(changelogPath)) throw new Error('CHANGELOG.md is missing')
  const entries = [...fs.readFileSync(changelogPath, 'utf8').matchAll(/^## \[(\d+\.\d+\.\d+)\] - (\d{4}-\d{2}-\d{2})$/gm)]
  if (entries.length === 0) {
    throw new Error('CHANGELOG.md has no "## [x.y.z] - YYYY-MM-DD" section')
  }
  if (entries[0][1] !== manifest.version) {
    throw new Error('package.json is ' + manifest.version + ' but the newest changelog entry is ' + entries[0][1])
  }
  // Every released number appears once, newest first, so the file reads as the history it is.
  if (new Set(entries.map((entry) => entry[1])).size !== entries.length) {
    throw new Error('CHANGELOG.md repeats a version')
  }
  const parts = (value) => value.split('.').map(Number)
  for (let index = 1; index < entries.length; index++) {
    const [newerMajor, newerMinor, newerPatch] = parts(entries[index - 1][1])
    const [olderMajor, olderMinor, olderPatch] = parts(entries[index][1])
    const descending = newerMajor > olderMajor
      || (newerMajor === olderMajor && newerMinor > olderMinor)
      || (newerMajor === olderMajor && newerMinor === olderMinor && newerPatch > olderPatch)
    if (!descending) throw new Error('CHANGELOG.md is not newest-first at ' + entries[index][1])
  }
  if (!manifest.files.includes('CHANGELOG.md')) throw new Error('files[] lacks CHANGELOG.md')
  if (manifest.license !== 'MIT' || !fs.existsSync(path.join(root, 'LICENSE'))) {
    throw new Error('license metadata and LICENSE file must agree')
  }
  // AGENTS.md is this repository's own agreement: it must exist, and it is not package content.
  if (!fs.existsSync(path.join(root, 'AGENTS.md'))) throw new Error('AGENTS.md is missing')
  if (manifest.files.includes('AGENTS.md')) {
    throw new Error('files[] ships AGENTS.md; it is repository guidance, not package content')
  }
})

console.log(failed === 0 ? 'ALL CHECKS PASSED' : failed + ' CHECK(S) FAILED')
process.exitCode = failed === 0 ? 0 : 1
