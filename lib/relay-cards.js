/**
 * The words the plugin puts on the cards the person reads.
 *
 * Everything a card carries from the hub — the request it quotes, the steps, the
 * questions, the options it recommends — is passed through untouched. What is left is
 * the frame around them: "Approve plan #3 and let the hub start?", "Request:", "Budget:",
 * "Do they stand?". Those words belong to this plugin, and they are the only part of the
 * card that used to ignore which language the person is writing in.
 *
 * Two languages are shipped. The language is taken from what the hub declared, and when
 * it declared nothing, read from the person's own quoted request; anything that cannot be
 * read falls back to English, because a card in a language nobody chose is worse than one
 * in the language of the code.
 */

/** The languages this plugin writes a card in. */
export const CARD_LANGUAGES = ['en', 'it']

/** The card language when nothing points elsewhere. */
export const CARD_FALLBACK = 'en'

/**
 * Words that carry a language rather than a meaning.
 *
 * Deliberately small and deliberately dull: this decides which of two frames to draw, not
 * what the person meant. A sentence with no marker in it is not guessed at.
 */
const MARKERS = {
  it: [
    'il', 'lo', 'la', 'gli', 'che', 'non', 'per', 'con', 'una', 'sono', 'questo', 'questa',
    'anche', 'quindi', 'più', 'già', 'perché', 'dalla', 'nella', 'degli', 'deve', 'serve',
    'cosa', 'così', 'solo', 'senza', 'dopo', 'prima', 'come', 'essere', 'fare', 'della',
  ],
  en: [
    'the', 'and', 'with', 'that', 'this', 'from', 'should', 'when', 'there', 'which', 'have',
    'will', 'need', 'into', 'about', 'they', 'them', 'than', 'because', 'before', 'after',
    'only', 'what', 'does', 'are', 'was', 'were', 'been', 'your', 'our', 'would', 'like',
  ],
}

const ACCENTS = /[àèéìòù]/g

/** How many whole words of `words` appear in `text`. */
function countOf(text, words) {
  let total = 0
  for (const word of words) {
    const found = text.match(new RegExp(`\\b${word}\\b`, 'g'))
    if (found !== null) total += found.length
  }
  return total
}

/**
 * The language one text is written in, or `null` when it does not say.
 *
 * @param text - The person's own words.
 * @returns `'it'`, `'en'`, or `null` for a text with no telltale word in it.
 */
export function detectLanguage(text) {
  if (typeof text !== 'string' || text.trim() === '') return null
  const lower = text.toLowerCase()
  const italian = countOf(lower, MARKERS.it) + (lower.match(ACCENTS) ?? []).length * 3
  const english = countOf(lower, MARKERS.en)
  if (italian === english) return null
  return italian > english ? 'it' : 'en'
}

/** The primary subtag of a language tag, lowercased: `it-IT` → `it`. */
function primaryOf(tag) {
  return typeof tag === 'string' ? tag.trim().toLowerCase().split(/[-_]/)[0] : ''
}

/**
 * Which language to write a card in.
 *
 * A declared language wins, even when it is one this plugin does not write: the card then
 * falls back to English, which is a stated choice rather than a guess. With nothing
 * declared, the person's own text decides.
 *
 * @param options - `declared` is the hub's tag; `texts` are the person's own words.
 * @returns A language this plugin writes, or the fallback.
 */
export function cardLanguage({ declared = null, texts = [] } = {}) {
  const primary = primaryOf(declared)
  if (primary !== '') return CARD_LANGUAGES.includes(primary) ? primary : CARD_FALLBACK
  const sample = texts.filter((text) => typeof text === 'string' && text.trim() !== '').join('\n')
  return detectLanguage(sample) ?? CARD_FALLBACK
}

/**
 * The frame of a card in one language.
 *
 * Functions where a sentence has to agree with a number, because "1 light decision" and
 * "5 light decisions" are a different sentence in both languages.
 */
const STRINGS = {
  en: {
    planHeader: 'Relay plan',
    planQuestion: (planId, steps, budget) => `Approve plan #${planId} and let the hub start? (${steps} steps, ${budget} relays)`,
    requestLabel: 'Request',
    budgetLine: (budget, perStep) => `Budget: ${budget} relays, ${perStep} per step.`,
    approve: 'Approve',
    approveWhy: 'The hub starts at step 1 and stays inside the plan.',
    refuse: 'Refuse',
    refuseWhy: 'Nothing runs: the hub plans again with what you tell it.',
    decisionsHeader: 'Decisions taken for you',
    decisionsQuestion: (count) => `The work needed ${count} light decision${count === 1 ? '' : 's'}, taken without stopping you. Do they stand?`,
    confirm: 'Everything is fine',
    confirmWhy: 'The work stands as it is.',
    change: 'I want to change something',
    changeWhy: 'Say what to change and the hub takes it from there.',
    decisionHeader: 'Decision',
    whyLabel: 'Why it comes up',
    recommended: ' (Recommended)',
    consentHeader: 'Relay to the hub',
    consentQuestion: (fromName, hubName) => `Allow "${fromName}" to send this request to the hub "${hubName}"?`,
    consentReason: 'This turn began with a direct message from the person, and a session reaches the others only through the hub. Allowing sends the request to the hub as a new message, for this turn only.',
    reasonLabel: 'Why it comes up',
    allow: 'Allow',
    allowWhy: 'The hub receives the request now. Nothing else is authorized, and the next direct message asks again.',
    deny: 'Deny',
    denyWhy: 'Nothing is sent. The session keeps working in its own conversation.',
  },
  it: {
    planHeader: 'Piano del relay',
    planQuestion: (planId, steps, budget) => `Approvi il piano #${planId} e il team leader parte? (${steps} passi, ${budget} relay)`,
    requestLabel: 'Richiesta',
    budgetLine: (budget, perStep) => `Budget: ${budget} relay, ${perStep} per passo.`,
    approve: 'Approva',
    approveWhy: 'Il team leader parte dal passo 1 e resta dentro il piano.',
    refuse: 'Rifiuta',
    refuseWhy: 'Non parte niente: il team leader ripianifica con quello che gli dici.',
    decisionsHeader: 'Decisioni prese per te',
    decisionsQuestion: (count) => `Il lavoro ha richiesto ${count} decision${count === 1 ? 'e' : 'i'} leggere, prese senza fermarti. Vanno bene?`,
    confirm: 'Va tutto bene',
    confirmWhy: 'Il lavoro resta com\'è.',
    change: 'Voglio cambiare qualcosa',
    changeWhy: 'Dimmi cosa cambiare e il team leader riparte da lì.',
    decisionHeader: 'Decisione',
    whyLabel: 'Perché conta',
    recommended: ' (Consigliata)',
    consentHeader: 'Relay verso il team leader',
    consentQuestion: (fromName, hubName) => `Consenti a "${fromName}" di inviare questa richiesta al team leader "${hubName}"?`,
    consentReason: 'Questo turno è nato da un messaggio diretto della persona e una sessione raggiunge le altre solo attraverso il team leader. Consentendo, la richiesta arriva al team leader come nuovo messaggio, solo per questo turno.',
    reasonLabel: 'Perché succede',
    allow: 'Consenti',
    allowWhy: 'Il team leader riceve la richiesta adesso. Nient\'altro è autorizzato e al prossimo messaggio diretto verrà chiesto di nuovo.',
    deny: 'Nega',
    denyWhy: 'Non parte niente. La sessione continua a lavorare nella propria conversazione.',
  },
}

/** The frame of a card, in a language this plugin writes. */
export function cardStrings(language) {
  const primary = primaryOf(language)
  return STRINGS[CARD_LANGUAGES.includes(primary) ? primary : CARD_FALLBACK]
}
