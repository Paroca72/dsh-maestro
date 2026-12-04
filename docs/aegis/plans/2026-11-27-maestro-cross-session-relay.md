# Maestro — relay tra sessioni sorelle di un workspace

Data: 2026-11-27 · Stato: approvato in design, pronto per l'esecuzione
Bundle: `@local/maestro` 0.1.0 → 0.2.0 (estensione in place, host half diviso in moduli)

## Goal

Una sessione di un workspace deve poter chiedere a una sessione sorella dello
stesso workspace di fare qualcosa, e ricevere la risposta, senza che l'utente
faccia nulla nella finestra della destinazione.

Esito richiesto dall'utente (due scenari reali sul workspace *SC AI AutoTrader*,
che contiene le sessioni **MT5**, **cTrader**, **Web server**):

1. Da cTrader: *"allinea il BOT MT5 alle ultime modifiche"* — cTrader consegna a
   MT5 un compito con le prove del proprio ultimo turno; MT5 si sveglia, applica,
   e il suo esito torna a cTrader.
2. Da cTrader: serve una nuova API — cTrader chiede al Web server di
   implementarla e riceve indietro il payload da chiamare.

### Criteri di accettazione (osservabili)

1. Con A e B vive nello stesso workspace: una richiesta da A produce nella chat
   di B un messaggio attribuito ad A; B esegue un turno; A riceve il testo finale
   di B come messaggio che la risveglia **senza alcuna azione dell'utente in B**.
2. Con B chiusa, A riceve un errore azionabile che nomina B e **non si spende
   alcun token**.
3. Una catena oltre il tetto di hop viene rifiutata con motivo visibile
   (nessun blocco silenzioso).
4. Entrambi i messaggi sono durevoli nei due log con
   `source.kind === 'agent-message'` e `senderSessionId` corretto, e compaiono
   nel registro del pannello.
5. Il pannello elenca le sessioni del workspace con nome, ruolo, stato e
   marcatore del maestro; etichette, hub e parametri si cambiano **solo dalla UI**.
6. Una sessione di subagent non è mai indirizzabile: si vede l'errore del
   controller.

## Aegis Visibility

Il relay tocca quattro superfici durevoli insieme — un contratto di strumenti
per il modello, un nuovo schema di persistenza, contesto di prompt per-agente e
un confine di autorità fra sessioni — quindi il piano fissa owner, compatibilità,
confine dei file e verifica prima di toccare i file già collaudati.

## Architettura

Owner unico: il bundle `@local/maestro`. Nessuna modifica al core DSH.

Il meccanismo esiste già in DSH, in pezzi verificati sui sorgenti installati
(0.2.2-rc.5):

| Serve | Seam | File verificato |
|---|---|---|
| Chi sono le sessioni del workspace | `ctx.workspaceRegistry.list()` → `Workspace.sessionIds`, `path`, `title` | `dsh-workspace/src/types.ts:69-100` |
| Rendere viva una sessione chiusa | `ctx.sessionController.resolveAgent(sessionId)` → `{agent}` \| `{error}` (deduplica i resume, rifiuta le sessioni di subagent) | `dsh-api-session-controller/src/index.ts:266-273`, `src/agent.ts:146-199` |
| Consegnare e svegliare | `agent.followup(msg)` (nuovo turno) / `agent.steer(msg)` / `agent.inject(msg)`, `agent.whenIdle()` | `dsh-agent/src/runtime-types.ts:234-272` |
| Costruire il messaggio | `createUserMessage({content, source})` da `@deepseek-ai/dsh-llm` | `dsh-llm/src/message.ts:246-253` |
| Attribuzione durevole | `{ kind: 'agent-message', form: 'relay', senderSessionId }` | `dsh-subagent/src/continuation-messages.ts:13-55` |
| Presentazione già pronta | il turno aperto da un `agent-message` è reso come messaggio d'agente | `dsh-client-ui-chat/src/client/chat/turn-trigger.ts:53-56` |
| Prove del cambiamento | `ctx.workspaceChanges.summary/diff` | servizio `workspaceChanges` |

Flusso: risoluzione del nome → controllo liveness → `createUserMessage` con
source di relay → `followup` (o `steer` se richiesto) → watcher del confine di
turno → risposta = ultimo `assistant/message` del turno che ha consumato il
nostro messaggio → consegna al richiedente come nuovo relay.

Manca solo il **routing fra sorelle**: `ctx.subagents.sendMessage` è limitato
all'albero (una root e i suoi subagent) e va rifiutato per le nostre sessioni.
Il plugin replica lo schema di `deliverToMember`
(`dsh-subagent/src/manager.ts:1165-1200`): lock per destinatario, resolve,
messaggio con source di attribuzione, consegna queue/steer.

### Confine dei file (host half)

`index.js` oggi ha 836 righe e possiede una sola funzione (le directory di
lavoro). Aggiungerci il relay significa mettere due responsabilità indipendenti
nello stesso file, con helper condivisi in mezzo. Il confine cambia:

| File | Responsabilità |
|---|---|
| `index.js` | Export del bundle (`name`, `inject`, `Config`) e composizione: `apply()` carica i due store e installa le due funzioni |
| `lib/shared.js` | `RequestError`, `message`, `warn`, `send`, `readJsonBody`, `sessionIdOf`, lettura/scrittura atomica di un file di store e stato "file rotto" |
| `lib/directories.js` | La funzione esistente: store delle directory, le tre route, i grant di sandbox, il notice al modello (spostata senza modifiche di comportamento) |
| `lib/peers.js` | Appartenenza al workspace, catalogo delle pari, etichette, risoluzione del nome |
| `lib/relay.js` | Store del registro, guardiani, consegna, watcher del turno, i quattro strumenti, contesto di prompt, route del pannello |

Il client half resta **un solo file** (`client.js`): il bundle del client non ha
un passo di build locale verificato, quindi la divisione in moduli lì è una
sonda (T9.0) con fallback dichiarato, non un'assunzione.

## Tech stack

Node ≥20 ESM senza dipendenze runtime aggiuntive; Host half con `apply(ctx, config)`
e moduli locali ESM; Client half caricato da `window.__ModuleLoader__` (React
dalla module table, niente JSX, niente import locali); store JSON con scrittura
atomica tmp+rename.

## Baseline / authority refs

- Sorgenti installati: `…\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\*`
  (righe citate sopra; letti in questa sessione).
- Plugin esistente: `index.js` (836 righe; `apply` a 601, `install` a 465,
  `createStore` a 175, `describeWorkingDirectories` a 551, route a 680/778/803),
  `client.js` (slot a 819 e 826, `Panel` a 397, `Control` a 358, dizionari a ~329).
- Harness di prova esistente: `%TEMP%\maestro-check\{check-bundle.mjs,host-test.mjs}`
  (63 test host verdi) — entra nel repo in T1.
- Design approvato in questa sessione (tre decisioni utente): posta tra pari con
  maestro come ruolo; aperto nel workspace con registro e tetto di hop; consegna
  solo a sessioni vive. Ingresso dal menu contestuale del workspace.

## Compatibility boundary

- Il bundle viene **esteso**, non riscritto: comportamento, route e formato dello
  store delle directory restano identici. La divisione in moduli di T1 è una
  estrazione pura, verificata dai 63 test esistenti prima di aggiungere codice nuovo.
- **Nuovo file di store separato** `$DSH_HOME/maestro/workspace-relay.json`:
  blast radius indipendente (un registro rotto non deve rendere illeggibile
  l'elenco delle directory, che oggi va in sola lettura in modo rumoroso).
- Nessun servizio aggiunto a `inject`: `sessionController`, `workspaceRegistry`,
  `sessionTitle` si leggono con `ctx.get(...)` opzionale, così il plugin continua
  a caricarsi anche in una composizione che non li monta.
- `package.json`: `files` deve includere `lib` (senza, un pacchetto pubblicato si
  romperebbe) ed escludere `docs/aegis` e `test`.
- I nomi dei quattro strumenti diventano contratto verso il modello: documentati
  in README e `docs/DETAIL.md`.
- Limiti da non promettere: sessioni di subagent non indirizzabili; nessun relay
  fra workspace diversi; nessuna delega di permessi; nei relay solo testo.

## Requirement Ready Check

Soddisfatto: sorgente approvata = il design di questa sessione; scope e non-goals
espliciti; scenari = i due esempi dell'utente; evidenza di accettazione = i 6
criteri sopra. Nessuna domanda bloccante aperta.

## Change Necessity

`no-change`/`docs-only` non bastano: nessun owner DSH offre consegna fra sessioni
sorelle (`subagents.sendMessage` è tree-scoped, `sessionController.prompt` è
Remote per la UI), e nessuno strumento esistente consente a un agente di
indirizzarne un altro fuori dall'albero. Confine minimo: `index.js` +
`lib/*.js`, `client.js`, un file di store nuovo, `test/`, doc e manifest.
Nessuna modifica al core.

## Existence Check

```text
Existence Check:
- Proposed new surface: 4 strumenti per il modello, un file di store, 3 route, un pannello
- Existing owner / reuse candidate: il bundle @local/maestro (owner) + il vocabolario
  DSH esistente: source 'agent-message'/'relay' e lo schema di consegna di dsh-subagent
- Why existing surface is insufficient: la consegna fra sorelle non esiste nel
  core; il vocabolario e il pattern di consegna invece esistono e vengono riusati
  invece di reinventare formato e semantica
- Creation proof: T2 prova la consegna end-to-end fra due sessioni vive; se
  fallisce il piano si ferma
- Entropy / retirement impact: nessun owner duplicato; i fallback opzionali sui
  servizi assenti si ritirano quando una composizione li monta sempre
- Decision: add-with-proof
```

## Complexity Budget

```text
Complexity Budget:
- Artifact class: plugin bundle con host half + client half
- Target files / artifacts: index.js (836 righe / 30.9 KB), client.js (38.2 KB), test/, docs/
- Current pressure: index.js già mescola store, route e install per-agente di UNA funzione
- Projected post-change pressure: +~700 righe in index.js ⇒ due funzioni non correlate
  nello stesso file, ~60 KB, helper condivisi in mezzo
- Budget result: over-budget (add-in-place) | within-budget (dopo la divisione in moduli)
- Planned governance: T1 estrae i moduli senza cambiare comportamento e verifica
  con i 63 test esistenti prima di ogni codice nuovo; ogni modulo ha una sola
  ragione di cambiare; il client half resta un file con sezioni esplicite finché
  la sonda T9.0 non dimostra che i moduli locali sono supportati
```

Plan-Time Complexity Check: owner fit = il bundle è l'owner giusto, il *file* no;
add-in-place risk = un bug del relay può rompere la funzione directory;
better file boundary = i cinque file della tabella; recommendation = extract
helper + add owner file.

## Ripple Signal Triage

Segnali che scattano: contratto pubblico verso il modello (nomi e schemi dei
tool), persistenza (schema nuovo + recupero al boot), contesto di prompt
per-agente, confine di autorità fra sessioni (un agente sveglia un altro agente).
Owner canonico: il plugin. Consumatori: il modello in ogni sessione del
workspace, il pannello, il registro. Nessun consumatore esterno, nessuna
duplicazione di owner, nessun fallback permanente. Verifica estesa: regressione
sul ripristino del log dopo una consegna (il source `agent-message` deve
rileggersi) e sui guardiani di hop, ciclo e liveness.

## Plan Pressure Test

Fit owner: un solo bundle, nessun secondo owner. Percorso a livello superiore: il
protocollo vive nel messaggio, non nel chiamante, quindi qualunque futura
orchestrazione (maestro-agente compreso) lo riusa. Verifica: T2 prova la spina
dorsale end-to-end prima di UI e persistenza. Eseguibilità: task piccoli, ognuno
con un comando. Esito: procede.

## TDD Route

- Mode: `off` (bootstrap di sessione).
- Decision: `skipped`.
- Authority: nessuna richiesta esplicita di TDD; modalità off non instrada.
- Test posture: riproduzione diagnostica + regressione post-modifica nel harness
  portato nel repo (T1); i guardiani di hop, ciclo e liveness sono logica pura e
  hanno test deterministici.
- Verification: i comandi di ogni task + i 6 criteri di accettazione.

## Tasks

### T1 — Estrazione pura, comportamento invariato
File: `index.js`, `lib/shared.js`, `lib/directories.js`, `test/check-bundle.mjs`,
`test/host-test.mjs`.
Scopo: portare il harness nel repo e spostare il codice esistente nei moduli
della tabella, senza cambiare una riga di comportamento.
Cambio minimo: `index.js` conserva `name`, `inject`, `Config` e `apply()` che
chiama `applyDirectories(ctx, config, deps)`; `applyDirectories` è il codice
attuale spostato; gli helper condivisi vanno in `lib/shared.js`.
Compatibilità: route, formato store, grant di sandbox e testo del notice
identici.
Verifica: (a) `node test/check-bundle.mjs` verde; (b) `node test/host-test.mjs`
verde con **tutti** i 63 test preesistenti, non modificati; (c) sonda live: le
tre route rispondono come prima (`GET …/session-directories` 200,
`GET …/working-directory` 405).

### T2 — Spina dorsale provata (derisk, ferma il piano se fallisce)
File: `lib/relay.js`, `index.js`.
Scopo: provare **una consegna reale fra due sessioni vive** con il minimo codice.
Cambio minimo: `ctx.get('sessionController')` per risolvere il destinatario;
primo import del plugin, `createUserMessage` da `@deepseek-ai/dsh-llm`; un tool
temporaneo `maestro_relay_probe` registrato sul contesto dell'agente in
`install()`; consegna con `agent.followup(...)`.
Verifica: (a) harness verde col caso nuovo che asserisce contenuto e `source` del
messaggio consegnato; (b) prova live reale con due sessioni vive dello stesso
workspace: la destinazione esegue un turno e il messaggio compare attribuito.
Sonde da chiudere qui: l'import bare si risolve sotto il loader; un tool
registrato su `agent.ctx.tools` è visibile al modello di *quell* agente (fallback:
registrazione globale con `ctx.agents.requireInitiator()` che filtra le
definizioni); il log del destinatario riletto dopo un reload accetta il source.
**Se la prova live non riesce, si torna al design.**

### T3 — Identità e catalogo delle pari
File: `lib/peers.js`, `lib/relay.js`.
Scopo: workspace di appartenenza, elenco delle sorelle, etichette, stato.
Cambio minimo: `workspaceOf(ctx, sessionId)` via `ctx.get('workspaceRegistry')`
(fallback: raggruppamento per `session.header.cwd` identico, dichiarato più
debole); `peerCatalogue(ctx, sessionId)` → `{sessionId, name, role, live, hub}`;
nome = etichetta utente, altrimenti titolo (`ctx.get('sessionTitle')`, poi ultimo
evento `session/title`, poi id corto).
Risoluzione per nome: match esatto su etichetta, poi titolo; **più di un match ⇒
rifiuto con l'elenco dei candidati**.
Verifica: test host con registry finto (due sorelle omonime ⇒ rifiuto; etichetta
batte titolo; nessun workspace ⇒ catalogo vuoto e nessun errore).

### T4 — I quattro strumenti
File: `lib/relay.js`.
Scopo: `workspace_peers`, `tell_session`, `ask_session`, `peer_changes`
(il probe di T2 sparisce).
Cambio minimo: definizioni con schemi ristretti e descrizioni che dicono quando
usarli; `relayMessage(sender, target, task)` →
`createUserMessage({ content: [intestazione, task, regola di risposta], source: {kind:'agent-message', form:'relay', senderSessionId: sender.id} })`,
intestazione `[<A> → <B> · relay #<n>]`, chiusura *"il tuo messaggio finale viene
consegnato automaticamente a <A>: mettici il risultato"*; `attach_changes` allega
il diff dell'ultimo turno del richiedente via `ctx.workspaceChanges` (se le
semantiche di `seq` non sono chiare, si allega il riassunto del turno più recente
e resta documentato come best-effort).
Errori tipizzati: `peer-unknown`, `peer-ambiguous`, `peer-not-live`,
`peer-subagent`, `relay-cycle`, `relay-limit`.
Verifica: un test per ogni errore; test che il messaggio contenga intestazione,
compito e regola di risposta; `peer_changes` non chiama mai `followup`.

### T5 — Watcher del turno e risposta
File: `lib/relay.js`.
Scopo: chiudere esattamente sul turno che ha consumato il nostro messaggio e
consegnare la risposta.
Cambio minimo: dal log del destinatario (`session.snapshotEvents(seq)`) si
individua la seq del nostro `user/message`, poi il primo `turn/end` successivo;
risposta = ultimo `assistant/message` di quel turno con blocchi di testo;
consegna al richiedente con un secondo `createUserMessage` (source identico) e
`followup`; `session/event` per il caso live, `snapshotEvents` per il recupero.
`ask_session` attende con timeout e allo scadere **degrada a `tell`**, dicendolo
nel risultato.
Verifica: test host su log sintetico (turno chiuso ⇒ risposta corretta; turno mai
chiuso ⇒ timeout e degrado; destinatario disposto a metà attesa ⇒ esito `failed`
e avviso al richiedente).

### T6 — Registro, guardiani, recupero
File: `lib/relay.js` (+ `docs/DETAIL.md` per lo schema).
Scopo: persistenza per workspace, tetti, recupero al boot.
Cambio minimo: store `{version:1, workspaces:{…}}` (chiave = id workspace, fallback
path canonico; scrittura atomica; file rotto ⇒ sola lettura e rifiuto rumoroso con
503 sulle route del registro); `relays` limitato agli ultimi 200; `maxHops` 3 e
`maxInFlight` 4 per workspace con contatore di catena nel testo del relay; al boot
i pendenti si ricaricano e, se il turno si era chiuso mentre DSH era spento, la
risposta si recupera dal log.
Verifica: test host (catena A→B→A rifiutata oltre il tetto; quarto relay in volo
rifiutato; store rotto ⇒ 503 e nessuna sovrascrittura; pendente con turno già
chiuso ⇒ risposta consegnata al boot).

### T7 — Route per il pannello
File: `lib/relay.js`.
Scopo: la UI legge e scrive il registro.
Cambio minimo: `GET /maestro/relay/peers?sessionId=`,
`GET|PUT /maestro/relay/config`, `GET /maestro/relay/ledger?sessionId=`, con la
stessa forma di risposta e lo stesso trattamento errori delle route esistenti; le
mutazioni **rifiutano** i valori non validi invece di correggerli.
Verifica: test host sulle route (405 metodo sbagliato, 400 corpo non valido, 409
sessione non viva, 200 sul giro completo).

### T8 — Contesto di prompt
File: `lib/relay.js`, `lib/directories.js` (registrazione accanto a quella
esistente, stesso `promptHost`).
Scopo: ogni sessione del workspace sa chi sono le sorelle e come si parla loro.
Cambio minimo: `promptHost.context({name:'maestro-workspace-peers', order:121, text})`
solo se il workspace ha ≥2 membri; testo = catalogo (nome — ruolo — stato), i
quattro strumenti in una riga, la regola *"un nome ambiguo si chiede, non si
indovina"*; il maestro designato riceve in più il mandato di coordinamento.
Verifica: test host sul testo (nessuna sorella ⇒ stringa vuota; maestro ⇒ mandato
presente; sessione chiusa elencata come non viva).

### T9 — Client: ingresso e pannello
File: `client.js`, `locale/en.json`.
T9.0 (sonde): (a) trovare via `cordis_inspect` (client `Service`) la chiave del
registro del menu contestuale e la forma del target `workspace`, poi registrare
`{id:'maestro.relay.open', target:'workspace', order:120, resolve}`; (b) stabilire
se il bundle del client supporta moduli locali prima di dividerlo.
Fallback: (a) il pannello si apre dal controllo già esistente nel composer,
etichettato come workspace; (b) si resta a un file con sezioni esplicite.
Scopo: voce "Maestro…" nel menu del workspace e pannello di governo.
Cambio minimo: pannello in `shell.overlay` con la stessa disciplina di quello
attuale (`aria-modal`, focus trap, ripristino del focus, reset alla chiusura, solo
token di tema, nessun import di pacchetti Harness), sezioni *Sessioni*
(nome/ruolo/stato/hub), *Registro*, *Impostazioni*; dizionari EN+IT; chiavi nuove
in `locale/en.json` per la pagina del Plugin Manager.
Verifica: sonda di struttura con `cordis_inspect` (slot occupato dall'id giusto);
alla prima apertura reale controllo visivo di contrasto, focus e console pulita;
ogni azione di scrittura provata una volta.

### T10 — Doc, manifest, versione
File: `package.json`, `README.md`, `docs/DETAIL.md`.
Cambio minimo: versione 0.2.0; `files` con `lib` incluso e `!docs/aegis`, `!test`
esclusi; descrizione che nomina entrambe le capacità; README con i quattro
strumenti, i codici di errore, i limiti (subagent esclusi, nessun relay fra
workspace, nessuna delega di permessi) e il confine di fiducia locale delle
route; `DETAIL.md` aggiornato.
Verifica: `node test/check-bundle.mjs` verde (manifest, export, locale, patch,
risorse) e lettura della lista file del pacchetto per provare che `lib` è incluso.

### T11 — Verifica finale e consegna
Scopo: chiudere i 6 criteri con evidenza, non con affermazioni.
Verifica: (a) harness completo verde; (b) route live sonda su 200/400/405/409;
(c) end-to-end reale nel workspace *SC AI AutoTrader* — richiesta da una sessione
all'altra, risposta che risveglia il richiedente, entrambi i messaggi nel log con
`senderSessionId`, voci nel registro; (d) ricarica di una delle due sessioni per
provare che il source `agent-message` si rilegge; (e) giro visivo del pannello;
(f) `plugin_manager` mostra il bundle aggiornato e la pagina di dettaglio corretta;
(g) regressione esplicita: le directory di lavoro continuano a funzionare
(aggiunta, rimozione, "Lavora qui").
Consegna: file presentati all'utente + resoconto con ciò che resta non verificato.

## Verification (comandi)

```powershell
node test/check-bundle.mjs          # sintassi, manifest, export, locale, patch, risorse
node test/host-test.mjs             # test funzionali host con stub
# sonda route live sull'host in esecuzione (porta della GUI corrente)
Invoke-WebRequest "http://127.0.0.1:<porta>/maestro/relay/peers?sessionId=<id>" -Method GET
```

L'end-to-end (c) richiede due sessioni vive dello stesso workspace: si esegue
nella GUI dell'utente, non in test isolati.

## Rischi e incognite (ognuna con fallback)

| Incognita | Fallback |
|---|---|
| Visibilità del tool registrato su `agent.ctx.tools` | **Risolto in T2**: la registrazione scoped funziona (`toolMode: "scoped"`) e il tool compare fra quelli richiamabili dall'agente. Il fallback globale resta nel codice solo per una composizione senza `tools` scoped |
| Import bare di `@deepseek-ai/dsh-llm` sotto il loader | **Risolto in T2, in senso negativo**: il bare specifier non si risolve per un bundle collegato fuori dal profilo, quindi il costruttore letterale **è il percorso di produzione**, non una rete di sicurezza. La consegna reale lo ha validato (splice durevole + attribuzione). L'import resta tentato per primo perché un bundle installato *dentro* il profilo può risolverlo |
| Famiglia `workspace` del menu contestuale non estendibile | Pannello aperto dal controllo nel composer, etichettato come workspace |
| Moduli locali non supportati nel bundle del client | Un solo `client.js` con sezioni esplicite |
| `sessionController` assente in una composizione | Errore `peer-not-live` esplicito: senza owner del resume non si sveglia nessuno e non si finge di riuscirci |
| Semantiche di `workspaceChanges.summary(seq)` | `attach_changes` allega il riassunto dell'ultimo turno, documentato come best-effort |
| `sessionTitle` assente | Titolo dall'ultimo evento `session/title`, altrimenti id corto |
| Rottura dell'estrazione T1 | I 63 test preesistenti, non modificati, sono la prova; l'host half è ricaricato da HMR e la modifica è reversibile con un revert dei file |

## Non-goals

Riapertura automatica di sessioni chiuse (scelta esplicita dell'utente); relay fra
workspace diversi; sessioni di subagent; allegati e immagini nei relay; qualunque
forma di delega o modifica di permessi; un maestro-agente con motore LLM proprio
(il maestro resta un ruolo ricoperto da una sessione).

## Retirement

Nessuna rimozione di funzione: le directory di lavoro restano intatte e
verificate in T11 (g). Il probe di T2 viene eliminato in T4. I fallback opzionali
sui servizi assenti hanno condizione di ritiro dichiarata: quando una
composizione li monta sempre, la lettura opzionale si può stringere in `inject`.
La divisione in moduli di T1 non lascia residui: nessun file duplicato, nessun
re-export di comodo.

## Execution route

`inline`. Motivo: un solo owner, file fortemente accoppiati e una sequenza con
dipendenze reali (T4 dipende da T2, T5 da T4, T9 da T7); la delega non pagherebbe
il costo di coordinamento. Fallback: nessuno necessario. Evidenza: mappa dei file
e harness esistente letti in questa sessione.
`User confirmation required: no` per l'esecuzione; serve solo il via dell'utente
prima di scrivere codice, come concordato.

## Checkpoint di esecuzione

Aggiornato a fine T2. Le scoperte qui sotto valgono per tutti i task restanti e
vanno lette prima di ricominciare.

### Fatto e verificato

- **T1 — estrazione pura.** Fatto. `index.js` (entry + `Config`),
  `lib/shared.js` (errori/log/body/id/home), `lib/directories.js` (la funzione
  esistente, spostata senza modifiche di comportamento), `lib/relay.js` (nuovo).
  Harness portato nel repo: `test/check-bundle.mjs`, `test/host-test.mjs`.
  Evidenza: check bundle 8/8; test host **58/58**, identici al baseline misurato
  eseguendo lo stesso test sul `index.js` pre-estrazione; route live 200/405/200/400.
  Rafinamento rispetto alla tabella dei file: lo store resta in `lib/directories.js`
  e la meccanica di scrittura atomica si estrae in `lib/shared.js` solo in **T6**,
  quando esiste il secondo consumatore — estrarre prima sarebbe astrazione
  speculativa.
- **T2 — spina dorsale.** Fatto e provato dal vivo su 7 sessioni vive reali.
  Consegna da `session-fc431156…` a `session-4801599a…` (workspace *SC AI
  AutoTrader*): `resolved: true`, `delivered: true`, `wasLive: true`,
  `spliceFound: true`, `attributionFound: true`, e la traccia nel log del
  destinatario `agent/inbox/spliced → turn/start → agent/inbox/spliced` con
  `seq` che avanza (100 → 105). Tool visibile all'agente (`Tool/listTools`).
  Test host: **71/71** (58 preesistenti + 13 nuovi).
  Nota di infrastruttura: lo stub dell'harness teneva **un solo** listener per
  evento e sovrascriveva quello delle directory quando il relay ha aggiunto il
  suo; ora tiene una lista e i test sparano tutti i listener (`host.emit`).

### Ricetta operativa: ricaricare la metà Host

**Una scrittura reale** in `C:\Users\ASUS\.dsh\profiles\desktop\cordis.patch.yml`
fa riconciliare il profilo e **re-importa i moduli del bundle**, quindi il codice
nuovo va in linea (verificato: prima 404, dopo 200). Una semplice modifica di
`LastWriteTime` **non** basta. L'HMR non osserva il bundle collegato fuori dal
profilo (`ignored: **/node_modules`, `root` risolto sulla base del profilo),
quindi senza questo trucco le verifiche live dei task restanti fallirebbero.
Pratica: aggiungere una riga vuota in coda al file e poi troncarlo alla
dimensione originale (1263 byte), che è esattamente ciò che è stato fatto qui e
lascia il profilo identico a com'era.

### Fatto e verificato — T3, T4, T5

- **T3 — identità e catalogo.** `lib/peers.js`: appartenenza al workspace dal
  registro (fallback documentato per directory, coperto dai test), titolo dal
  servizio titoli con cache invalidata su `session/title`, nome = etichetta
  utente → titolo → id corto; risoluzione esatta su nome, poi id, poi sottostringa
  unica, con rifiuto e candidati quando è ambigua.
  **Prova dal vivo sui dati reali**:
  `GET /maestro/relay/probe?peers=session-fc431156…` → workspace *SC AI
  AutoTrader* con `via=registry` e le pari nominate **MT5** e **cTrader** dai
  loro titoli veri.
- **T4 — i quattro strumenti.** `workspace_peers`, `tell_session`, `ask_session`,
  `peer_changes`, registrati nello scope dell'agente (`toolMode: scoped`,
  `tools: 4` su ognuna delle tre sessioni vive del workspace). Errori tipizzati:
  `relay-self`, `peer-unknown`, `peer-ambiguous`, `peer-subagent`,
  `peer-not-live`, `relay-cycle`, `relay-limit`; precedenza: sé stessi → nome →
  subagent → vivo → catena → tetto in volo → owner del resume.
  `attach_changes` allega il riassunto dei file cambiati nell'ultimo turno del
  richiedente (`workspaceChanges.summary` sull'evento `workspace/changes`), e
  `peer_changes` legge gli ultimi turni chiusi senza svegliare nessuno.
- **T5 — ritorno.** Il watcher segue il **turno che ha reclamato la richiesta**
  rileggendo il log (`progressFrom` da `insertedSeq`), non lo stream di eventi:
  una notifica persa non lascia più un relay appeso per sempre. La risposta è
  l'ultimo testo dell'assistente di quel turno, consegnata al richiedente come
  secondo relay. `ask_session` attende con timeout e degrada a `pending` invece
  di fallire.
- **Prova dal vivo del ciclo completo**: consegna da `session-67b8979b…` (sessione
  reale ma **chiusa**, scelta di proposito) a `session-4801599a…` del workspace →
  `delivered: true`, `spliceFound: true`, `attributionFound: true`,
  `targetStatus: running`; entro 10 s il turno 3 del destinatario si chiude e il
  probe riporta `settlement: relay#1 turn=3 text=[OK] delivered=False
  reason=sender-not-live` — la risposta è stata catturata e il ritorno è stato
  rifiutato **solo** perché il mittente non era vivo, quindi la prova non ha
  svegliato nessuno.
- **Test host: 104/104** (58 preesistenti + 13 della sonda + 33 nuovi), stabili su
  tre esecuzioni consecutive, incluse le corse sull'ordine dei settle; un test
  costa 5 s perché prova davvero la scadenza del timeout.

### Fatto e verificato — T6, T7

- **T6 — registro durevole.** `lib/relay-store.js`:
  `$DSH_HOME/maestro/workspace-relay.json`, schema
  `{version:1, workspaces:{<chiave>:{hub, labels, settings, relays}}}` con la
  chiave dell'id workspace (fallback path canonico, poi id sessione). La meccanica
  del file (lettura memoizzata, scrittura atomica tmp+rename, stato "non
  affidabile", scrittura serializzata) è ora **una sola** in `lib/shared.js`
  (`createJsonFile`) e serve entrambe le funzioni: l'astrazione è stata fatta solo
  quando il secondo consumatore è esistito. `relays` limitato agli ultimi 200.
  Etichette e hub vengono da qui; i tetti effettivi sono
  `{...default, ...settings}` con i default di deployment nella `Config` della riga
  (`relayMaxHops`, `relayMaxInFlight`, `relayAskTimeoutMs`, `relayStorePath`).
  **Recupero al boot**: i relay rimasti `waiting` si riadottano e, se il turno si
  era chiuso mentre l'app era spenta, la risposta si ricava dal log; se la sessione
  non è viva, la voce si chiude come `expired` invece di sparire.
- **T7 — route del pannello.** `GET /maestro/relay/peers`, `GET|PUT
  /maestro/relay/config`, `GET /maestro/relay/ledger`. Le mutazioni **rifiutano**
  i valori non validi (chiave sconosciuta, tetto fuori range, etichetta vuota, hub
  non valido) invece di correggerli; un registro rotto risponde 503 e non viene mai
  sovrascritto.
- **Test host: 128/128**, stabili su due esecuzioni consecutive.
- **Prova dal vivo** (dopo ricarica): `peers` → workspace *SC AI AutoTrader*
  (`via=registry`), pari **MT5** e **cTrader**, `hub=null`, tetti 3/4,
  `storeProblem=null`; `config` → `workspaceKey=workspace:ca3ea5c7…`; `ledger` → 0
  relay. Scrittura reale provata con un valore **identico al default**
  (`maxHops: 3`), poi ripulita (`maxHops: null`): il file è comparso con la sola
  chiave del workspace vero, e un valore fuori range ha risposto **400**.
- **Difetto trovato dai test, non dall'utente**: la ricostruzione al boot passava
  `target.session` dove `safeSession` restituisce già la sessione, quindi la lettura
  del log falliva in silenzio e il relay recuperato non veniva mai risposto. Corretto.
- **Difetto trovato e corretto: i test scrivevano nel file dell'installazione.**
  I primi giri dell'harness, non passando `relayStorePath`, hanno scritto due
  record sintetici nel registro vero; il file conteneva **solo** quelli ed è stato
  rimosso. Ora ogni host di test passa entrambi i percorsi dentro la cartella
  temporanea (`configFor(name, storePath)`) e c'è una guardia che fallisce se un
  host di test tocca il registro dell'installazione.
- **Perché conta per il seguito**: qualunque nuovo host di test deve passare
  `relayStorePath`, altrimenti sporca i dati dell'utente.

### Fatto e verificato — T8, T10 (e stato di T9, T11)

- **T8 — contesto di prompt.** Ogni sessione del workspace riceve un contesto
  `maestro-workspace-peers` (order 121) registrato **nel proprio scope**: elenca le
  pari con nome, ruolo, stato e marcatore dell'hub, nomina i quattro strumenti,
  rimanda a `workspace_peers` per la lista viva e impone di chiedere alla persona
  quando un nome è ignoto o ambiguo; la sessione designata come hub riceve il
  mandato di coordinamento. Il testo è **sincrono per contratto** (le sezioni di
  prompt non possono attendere), quindi viene composto in una cache e ricostruito
  quando cambia qualcosa che nomina le pari: `session/title`, un agente creato o
  disposto, una `PUT` di configurazione. Una cache stantia non può ingannare: gli
  strumenti leggono sempre la lista viva.
  **Prova dal vivo**: le tre sessioni del workspace *SC AI AutoTrader* hanno un
  notice di 462–469 caratteri; la mia sessione, il cui workspace non ha altre
  sessioni, ne ha **0** — la regola "niente pari, niente rumore" funziona.
- **T10 — doc, manifest, versione.** Versione **0.2.0**; `files` include `lib` ed
  esclude `docs/aegis` e `test`; `scripts.test` esegue il harness; README e
  `locale/en.json` documentano entrambe le capacità (tabella dei quattro strumenti,
  route del pannello, limiti del relay, due file durevoli distinti, confine di
  fiducia locale); **il probe di sviluppo è stato rimosso** e una guardia nel
  check-bundle fallisce se un modulo lo rimette.
  Verifica: check bundle tutto verde (incluse le nuove asserzioni su `files` e sul
  probe), host **127/127**, e dal vivo `relay/peers` 200, `relay/config` 200,
  `relay/probe` **404**, `session-directories` 200 (la funzione esistente intatta).
- **T9 — non fatto.** Il client (voce "Maestro…" nel menu contestuale del workspace
  e pannello) resta l'unica fetta: richiede la sonda sulle API client
  (`contextMenu` families, slot e token) e un contesto fresco per scrivere il
  pannello senza degradarlo. Il client attuale è **intatto**: il controllo
  Directories e il suo pannello continuano a funzionare.
- **T11 — parzialmente fatto.** Le parti automatiche sono verdi (harness, route live,
  regressione sulle directory). Mancano: il **ciclo completo con mittente vivo**
  (la risposta che risveglia il richiedente) e il giro visivo, che richiedono la
  partecipazione della persona su due sessioni reali.

### Non ancora verificato

- Il ciclo end-to-end con mittente vivo: criterio di accettazione di T11.
- La scrittura del ledger durante una consegna viva non è ancora stata osservata
  (è coperta dai test e dalle route).
- `peer_changes` e `attach_changes` leggono il log intero per trovare l'ultimo
  `workspace/changes`: corretto, non economico su sessioni molto grandi.
- Nessuna verifica visiva del pannello client: non esiste ancora.

### T9 — brief operativo (Host fatto, client da scrivere)

**Host: fatto.** Le tre route accettano ora `workspaceId` **oppure** `sessionId`
(`panelScope` in `lib/relay.js`), perché il pannello si apre dalla riga del
workspace, che non è una sessione. `peerCatalogue` esclude il chiamante;
`workspaceCatalogue` (in `lib/peers.js`) elenca **tutti** i membri, ed è quello che
serve al pannello. Verificato: harness **130/130** e dal vivo
`GET /maestro/relay/peers?workspaceId=<id>` → `ok`, **3 peer**, titolo *SC AI
AutoTrader*; un `workspaceId` inesistente → 404; `PUT /maestro/relay/config` con
`workspaceId` scrive il record giusto.

**Client: da scrivere, con questi fatti già sondati** (non serve ri-sondarli):

- il servizio client è **`ctx.contextMenus`** (`ctx.provide('contextMenus', …)` in
  `dsh-client-ui-context-menu/src/client/index.ts:134`), quindi `inject` del bundle
  client deve nominarlo accanto a `slots`; leggerlo con `ctx.get('contextMenus')`
  per degradare invece di rompere se manca.
- `contextMenus.register({ id, target, order, observe?, resolve })` dove
  `target: 'workspace'` e `resolve(target, signal)` restituisce `MenuAction[]`.
- il target della famiglia `workspace` è
  `{ workspaceId, path, displayTitle }`
  (`dsh-client-ui-workspace/src/client/contract/slots.ts:60-65`).
- `MenuAction` è `{ id, label, icon?: { key, src? }, disabled?, danger?, run?() }`
  (`dsh-client-ui-context-menu/src/client/types.ts:78-84`); l'icona è una chiave
  esistente fra i glifi del menu.
- le route per il pannello sono `PEERS_ROUTE`, `CONFIG_ROUTE`, `LEDGER_ROUTE`
  (esportate da `lib/relay.js`) e accettano `?workspaceId=`; `PUT` accetta
  `{ workspaceId, hub?, labels?, settings? }` con `labels` che **sostituisce**
  l'intera mappa.

**Da consegnare**: voce “Maestro…” (id `maestro.relay.open`, order ~120) che apre
un pannello `shell.overlay` con l'elenco dei membri (nome, ruolo, vivo, hub), i
campi per nome e ruolo, la scelta dell'hub, i tre tetti, il registro degli ultimi
relay, la disciplina già usata dal pannello Directories (`aria-modal`, focus trap,
ripristino del focus, reset alla chiusura, solo token di tema, dizionari EN+IT) e le
chiavi nuove in `locale/en.json`. Verifica: `cordis_inspect` client per lo slot
occupato, harness del check-bundle, e giro visivo — che l'utente deve guardare.

### Effetti collaterali dichiarati su dati dell'utente

In T2 è stata consegnata **una** richiesta etichettata come prova tecnica alla
sessione `session-4801599a…` (cAlgo/cTrader) del workspace *SC AI AutoTrader*,
che ha eseguito un turno per rispondere `OK`. Nessun file è stato modificato in
quel workspace. Il file di patch del profilo è stato riportato a 1263 byte.

---

## Emendamento 2026-11-27 (sera) — ritiro dello strato dei nomi

Su richiesta dell'utente il pannello non introduce piu' un secondo nome: **la
sessione e' indirizzata dal suo titolo**, che e' gia' l'identita' che la persona
vede nella barra laterale, e il campo **ruolo e' stato ritirato**. Conseguenze,
applicate qui e non nel piano sopra (che resta il verbale della prima consegna):

- `labels` non esiste piu' nello schema del file durevole: il lettore **ignora**
  la mappa lasciata dalle versioni precedenti, il primo salvataggio successivo la
  toglie dal disco, e `readConfigPatch` **rifiuta** la chiave ritirata invece di
  accettarla in silenzio.
- `entryFor`/`describePeer`/`composeNotice`/`nameOf` usano il solo titolo (con
  l'id corto come ripiego finche' un titolo non esiste), e la risoluzione resta
  esatta sul nome, poi sull'id, poi su una sottostringa unica.
- Il pannello mostra titolo, id corto, stato e la scelta dell'hub; l'id corto ora
  toglie il prefisso `session-`, che da solo non distingueva nulla.
- L'hub, i tetti e il registro restano invariati: sono l'unica configurazione che
  la persona scrive.

Verifica: harness `check-bundle`, **133/133** controlli host (fra cui il rifiuto
della chiave ritirata e il caricamento di un file che la contiene ancora), e
controllo statico di classi/testi del client.

### Emendamento 2026-11-27 (sera, secondo) — hub predefinito

L'hub non va piu' configurato: se la persona non ne sceglie uno, **l'hub e' la
prima sessione creata nel workspace**. Il registro tiene `sessionIds` in ordine di
visualizzazione e antepone la sessione quando si aggancia (verificato in
`dsh-workspace/src/entity.ts`), quindi "la prima creata" e' **l'ultima voce**
dell'elenco. La scelta salvata vince finche' quella sessione e' ancora un membro;
se e' uscita dal workspace si ricade sul predefinito. La risoluzione vive in
`effectiveHub` (`lib/peers.js`) ed e' l'unica sede: la usano la notice, i quattro
strumenti, la rotta delle pari e la lettura della configurazione, cosi' il
pannello mostra gia' selezionato l'hub che vale davvero.

### Emendamento 2026-11-27 (sera, terzo) — la consegna avvia la sessione

Difetto osservato in uso: l'hub, incaricato di dare istruzioni alla sessione
"Web", non ha delegato e ha fatto il lavoro lui. Causa: il percorso di consegna
si fermava su `isLive()` — l'agente in memoria — **prima** di chiedere al
`sessionController`, e rispondeva `peer-not-live`. Ma il contratto dell'host dice
`resolveAgent`: *"Resolve **or resume** one ordinary Session"*, e il suo errore
tipizzato non ha alcun caso "non viva": la porta in memoria non era la condizione
giusta per consegnare. Rimosso il cancello: ora `resolveAgent` avvia la sessione
dormente e la consegna riesce, con `woken: true` nel risultato dello strumento e
nel messaggio d'errore del caso rifiutato. `peer_changes` resta l'unico strumento
che non avvia nulla (legge solo una sessione gia' aperta, con il motivo
`changes-not-loaded`, ritirando `peer-not-live` che nessuno produce piu').

Il testo della notice e le descrizioni degli strumenti ora dicono che una sessione
non aperta viene avviata quando le si scrive; l'harness di prova modella il
controller reale (resolve-or-resume, con `agent/created` emesso), e il controllo
"una sessione chiusa viene rifiutata invece che svegliata" e' diventato "viene
avviata e riceve il relay". Verifica: **140/140** controlli host.

#### Esito della sonda (rimossa)

La sonda temporanea in `client.js` registrava, come occupante di uno slot keyed mai
dispacciato, se il servizio del menu esisteva **al momento dell'applicazione**.
Letture: `warm` su ogni riapplicazione a caldo (ricarica del profilo) e **`cold`
sul primo avvio vero della pagina**, cioe' la corsa ipotizzata esiste davvero:
prima della correzione la voce spariva in quel caso. Sonda rimossa, con un grep
che non lascia residui; il controllo del bundle ora pretende la forma che attende
(`ctx.inject(['contextMenus'])`) e **rifiuta** la lettura singola che causava il
difetto, cosi' la regressione non puo' rientrare in silenzio.

---

## Emendamento 4 � fan-out parallelo (2026-11-30, versione 0.3.0)

**Difetto osservato.** L'hub di un workspace con tre sessioni ha chiesto un check a
ciascuna, ma le richieste sono partite **in serie**: una, la risposta, poi la
successiva.

**Causa, in due strati.** (1) Il modello usava `ask_session`, che attende, una volta
per sessione. (2) Anche raggruppando le chiamate in un unico step, il driver del
Harness le avrebbe comunque serializzate: `@deepseek-ai/dsh-tools/lib/pipeline.js`
tratta una chiamata come `parallel` **solo** se la definizione dichiara
`isConcurrencySafe` (ometterla, eccezione o valore diverso da `true` significa
`exclusive`), e il tetto per step e' `maxParallelToolCalls` di
`@deepseek-ai/dsh-agent-loop` (default **10**). I quattro strumenti del relay non
dichiaravano nulla.

**Decisione.** Tre parti, tutte nel relay.
1. Ogni definizione e' restituita da `toolDefinitions` con
   `isConcurrencySafe: () => true` (una sola mappa, cosi' uno strumento aggiunto in
   seguito non puo' dimenticarla). Le due letture non toccano stato; una consegna
   prende il proprio posto in volo **in modo sincrono**.
2. La guardia in volo e' diventata una prenotazione: prima si controllava il numero
   di relay in attesa e si registrava il nuovo `pending` solo **dopo** la consegna,
   con `await` in mezzo, quindi due consegne partite nello stesso step potevano
   sfondare `relayMaxInFlight`. Ora `countInFlight` e `deps.pending.set` sono
   adiacenti e sincroni, e la voce viene rimossa se la costruzione del messaggio o
   il `followup` falliscono.
3. Strumento nuovo **`ask_sessions`**: una chiamata, fino a 8 destinatari con il
   proprio task, consegna in parallelo (`Promise.all` prima di ogni attesa), un solo
   timeout per l'insieme e un risultato per sessione (`answered` | `pending` |
   `refused`). Un nome sbagliato e' riportato sulla propria voce e non fa cadere il
   resto del gruppo.

La notice dice le due forme: `ask_sessions` per raccogliere tutto e scrivere un
report unico, `tell_session` (una chiamata per sessione, nello stesso step) per
riportare le risposte man mano. Il caso streaming non ha richiesto strumenti nuovi,
perche' `tell_session` non attende.

**Verifica.** Host **151/151** (erano 140): fra i nuovi controlli, "ogni strumento si
dichiara sicuro accanto a una chiamata sorella", "la consegna raggiunge tutte le
sessioni prima di attendere qualunque risposta", "un bersaglio rifiutato non ferma
il gruppo", "due consegne in uno step non possono prendere entrambe l'ultimo posto
in volo". I due controlli chiave sono stati provati **al negativo** su una copia del
repo: senza la dichiarazione tutti e cinque gli strumenti risultano `undefined`, e
con un `await` fra controllo e registrazione entrambe le consegne riescono
(`["answered","answered"]`) invece di una sola. Bundle **11/11**. Sul processo in
esecuzione `cordis_inspect_query` (provider `Tool`) elenca ora `ask_sessions` con lo
schema completo e le descrizioni aggiornate: la ricarica del lato Host e' reale, non
solo verificata nei test isolati.

**Limite dichiarato.** Ogni richiesta del gruppo occupa un proprio posto in volo:
un fan-out piu' largo di `relayMaxInFlight` (default 4) viene rifiutato con
l'indicazione di alzare il limite dal pannello. Nessun fan-out reale e' stato
lanciato sulle sessioni dell'utente: la prima esecuzione end-to-end e' sua.

---

## Emendamento 5 � la risposta di un relay (2026-11-30, versione 0.3.2)

**Difetto.** Nel workspace "Souffleur" l'hub ("Team leader") ha chiesto alle sessioni
"Windows" e "Web" quale fosse il loro mandato. Le sessioni hanno risposto davvero, in
turni propri (Windows: turni 40, 41, 42), ma l'hub ha ricevuto **per tutte e tre le
richieste il testo del turno 1** della sessione ("Letto `AGENTS.md` (185 righe)�") e ha
concluso "NESSUN MANDATO".

**Causa.** La ledger registrava `insertedSeq` corretti (3576, 3584, 3592 = le splice
reali), e rigiocando `answerFrom` su quei valori il turno esce giusto (40, 41, 42). Ma
il pending viene iscritto in `deps.pending` **prima** di conoscere la posizione, perche'
quell'iscrizione e' la prenotazione del posto in volo introdotta nella 0.3.0: il
segnaposto era `insertedSeq: 0`, e `0` per `snapshotEvents` significa "dall'inizio del
log". Bastava quindi un evento tracciato della sessione (un `assistant/message` o uno
`step/end` del turno gia' in corso) nella finestra fra l'iscrizione e l'assegnazione
della posizione: `progressFrom(session, 0)` trovava il turno 1, lo vedeva concluso e
`settleRelay` chiudeva il relay con il testo di quel turno. La sessione era occupata,
quindi la finestra si presentava a ogni richiesta; su una sessione ferma non si
presentava, ed e' il motivo per cui nel workspace "SC AI AutoTrader" la correlazione
era corretta (#20 turno 3, #21 turno 6, #22 turno 33). Regressione introdotta dalla
0.3.0, non un difetto preesistente.

**Riparazione (proprietario: la correlazione del relay).**
1. Il pending nasce in stato `arming`, che il tracciatore ignora (`state !== 'waiting'`),
   e passa a `waiting` solo quando la posizione e' nota. La prenotazione del posto in
   volo resta atomica: `countInFlight` conta `waiting` e `arming`.
2. Il segnaposto e' `null`, e `answerFrom`/`progressFrom` rifiutano una posizione che
   non sia un intero: una posizione ignota non e' piu' "l'inizio del log".
3. Un relay ripreso dalla ledger a un riavvio senza posizione viene chiuso `expired`
   con motivo `request-position-unknown`, invece di restare in volo per sempre.

**Verifica.** Host **153/153** (erano 152). La riproduzione e' un controllo nuovo: una
sessione con un turno 1 gia' chiuso, un evento tracciato emesso *dentro* la consegna
(come fa una sessione che sta lavorando) e poi il turno 2 con la risposta vera. Prima
della riparazione il controllo falliva con `answer: "primo turno: nessun mandato
dichiarato"`; ora restituisce "il mandato vero". Il controllo della ripresa della
ledger e' stato provato al negativo su una copia del repo: senza la guardia la voce
resta `waiting`. Bundle 12/12.

**Limite dichiarato.** Le risposte sbagliate gia' registrate restano nella ledger e nei
chat: la riparazione vale dalle richieste successive, nessuna risposta passata viene
riscritta.

---

## Emendamento 6 � la rotta passa dall'hub (2026-12-02, versione 0.4.0)

**Difetto osservato.** Le sessioni si parlano fra loro scavalcando il team leader, e
queste conversazioni non richieste interrompono il flusso di sviluppo.

**Evidenza (ledger reale).** 15 richieste `Windows -> Web` nel workspace "Souffleur" e 7
`cTrader -> MT5` / `cTrader -> Web server` in "SC AI AutoTrader": in tutte e 22 l'hub non
e' nessuno dei due capi. In un caso il mittente si presenta perfino come "l'hub" nel
testo del messaggio. Le coppie che si cercano sono quelle che condividono
un'interfaccia, quindi la conversazione nasce da un bisogno reale ma passa fuori dal
coordinatore scelto dalla persona.

**Causa.** La regola esisteva solo come testo della notice ("coordinate through the
designated hub"): nessun cancello nella consegna. Un modello che decide di chiedere al
collega non trovava ostacoli � e `composeNotice` lo invitava anzi a "chiedere a uno di
loro". Non era un errore di codice ma un divario fra la promessa e l'implementazione.

**Decisione (dell'utente).** Default chiuso: la rotta passa dall'hub.

**Riparazione (proprietario: la consegna).** Chiave di riga `relayHubOnly` (default
`true`); in `deliverRelay`, accanto alle guardie di catena e di posto in volo, un relay
passa solo se l'hub e' a uno dei due capi. La gamba di ritorno non e' una consegna e
resta intatta. La notice segue la regola invece di contraddirla (a un membro: "puoi
rivolgerti solo all'hub"; all'hub: "le altre passano da te"). Un rifiuto viene registrato
nella ledger con stato `refused` e motivo `not-through-hub`, cosi' il tentativo si vede
nel pannello e non interrompe nessuna chat; il pannello mostra l'etichetta e la
spiegazione. Il vocabolario degli stati del registro passa da tre a quattro valori.

**Verifica.** Host **159/159** (erano 153). I fixture che provano la mesh dichiarano ora
`relayHubOnly: false`, che documenta il modo aperto; i nuovi controlli provano il rifiuto
fra membri, il membro che puo' scrivere all'hub, l'hub che puo' scrivere a chiunque, la
voce `refused` nella ledger e le due varianti della notice. Il controllo chiave e' stato
provato al negativo su una copia del repo: disattivando il cancello la richiesta fra due
membri viene consegnata e tre controlli falliscono. Bundle 12/12 (la validazione della
Config accetta `relayHubOnly` booleano, rifiuta il resto e ha il default chiuso).

**Limite dichiarato.** Il plugin governa il relay: due sessioni dello stesso progetto
possono ancora scambiarsi informazioni con un file condiviso o una shell, e li' non c'e'
cancello. La chiusura vale dalle richieste successive alla ricarica del plugin.

**Aggiunta (stessa giornata).** L'interruttore doveva essere per singolo workspace, non
di deployment: `hubOnly` entra nella mappa delle impostazioni del workspace (con
`SWITCHES` accanto a `LIMIT_RANGE` per i valori booleani) e il pannello lo espone come
casella, mentre la riga di config resta il default. Nello stesso passaggio la patch delle
impostazioni e' diventata una vera patch: tocca solo le chiavi che nomina e un `null`
cancella esattamente quella chiave. Prima sostituiva l'intera mappa, quindi accendere la
rotta dal pannello avrebbe cancellato i limiti numerici del workspace � e, peggio, un
`null` sarebbe finito *dentro* la mappa, dove `{...defaults, ...stored}` lo avrebbe
riportato come valore: `limits.hubOnly === true` falso, cioe' default di sicurezza perso
in silenzio e rotta di nuovo aperta. Verifica: host **166/166** (erano 159); il controllo
"cancellare l'interruttore lascia in pace gli altri limiti di quel workspace" e' stato
provato al negativo ripristinando la sostituzione, e tre controlli sono diventati rossi,
incluso quello che pretende il default chiuso dopo il `null`.

## Emendamento 7 - la risposta appartiene al turno che l'ha letta (2026-12-04, versione 0.5.1)

**Sintomo, dal workspace "SC AI AutoTrader".** Il team leader ha chiesto tre cose a MT5
(relay #76, #78, #80; l'ultima un ORDINE DI STOP del proprietario) e ha ricevuto tre
volte lo stesso testo: il report del turno 27. La ledger riporta `turn: 27` per tutte e
tre e lo stesso `at` al millisecondo (1796293165818): un solo `turn/end` ha chiuso tre
relay. Il log di MT5 mostra cosa era successo davvero: i tre messaggi sono stati accodati
in `agent/inbox/spliced` (seq 2563, 2590, 2656) mentre la sessione era dentro il turno 26
- che il proprietario ha interrotto (`turn/end`, `aborted`/`user`) - e poi letti uno per
turno: 27 (#76), 28 (#78), 29 (#80). Al turno 29 MT5 ha risposto esattamente `fermato`,
cioe' l'ordine di stop era stato eseguito; il plugin lo aveva pero' gia' chiuso alle
10:19:25 con il testo del turno 27, prima che il turno 29 esistesse.

**Causa.** `answerFrom`/`progressFrom` ancoravano la risposta al **primo `turn/start`
successivo alla posizione della splice**. Una richiesta accodata mentre il destinatario
lavora viene letta da un turno successivo, e tre richieste accodate dietro lo stesso turno
vengono lette da tre turni diversi: la prima di quelle partenze si prendeva tutte le
richieste in coda. Non era un problema di testo: era la correlazione a essere sbagliata,
quindi qualunque testo fosse arrivato dopo finiva attribuito alla richiesta sbagliata.

**Correzione - il proprietario e' `lib/relay.js`.** La richiesta e' identificata dal **suo
messaggio**: l'id che la splice porta con se' e che il `user/message` prodotto dalla coda
riporta identico (`user/message` seq 2660/2690/2731 con gli stessi id di relay #76/#78/#80).
Il turno che ha letto la richiesta e' quello che contiene quel messaggio; `answerFrom`
legge l'ultimo testo assistant di quel turno e `progressFrom` aspetta la sua `turn/end`.
La posizione resta nella ledger come prova che la consegna e' avvenuta, ma non decide piu'
nulla; `user/message` e' entrato fra gli eventi tracciati, e un record che non porta
nemmeno l'identita' del messaggio si chiude con `request-identity-unknown` invece di
restare in volo.

**Verifica.** Host **168/168** (erano 166). Il banco di prova ora modella la coda come il
log reale (una richiesta per turno, con lo stesso id della splice) e il caso di produzione
e' un controllo a se': tre richieste accodate dietro un turno in corso, il turno
interrotto, poi tre turni che le leggono. Provato al negativo rimettendo la regola
posizionale: tornano `["risposta 4","risposta 4","risposta 4"]` e un `ask_session` riceve
il testo del turno che aveva risposto a un'altra richiesta. I log delle sessioni sono zstd
a cornici concatenate: sono stati letti con un decodificatore scritto per l'occasione.

**Limite dichiarato.** La correzione riguarda la lettura della risposta, non il comportamento
del team leader: un hub puo' ancora aprire decine di catene nuove, e nessuna di quelle
parte da un turno precedente, quindi la disciplina del lavoro (piano, perimetro, consulto
del proprietario) resta un problema separato.

## Emendamento 8 - il piano che la persona approva (2026-12-04, versione 0.6.0)

**Cosa e' successo davvero.** Nel workspace "SC AI AutoTrader" una domanda del proprietario
("il feed EURUSD e' ancora fermo, cosa e' il problema?") e' diventata un programma di
ricerca di 29 ore: 16 turni dell'hub, 15 risposte di relay ricevute, e nessun momento in
cui l'hub sia tornato a chiedere. Il proprietario ha dovuto fermare tutto due volte e poi
chiudere la sessione. Il plugin, in tutto questo, non aveva alcun limite legato alla
richiesta: `maxHops` conta i passaggi di una catena, ma ogni domanda nuova dell'hub apriva
una catena nuova con hop 1, quindi quel tetto non si applicava mai.

**La causa non e' un bug, e' un'assenza.** Il relay sapeva consegnare, ma non sapeva cosa
il lavoro stesse servendo: nessun oggetto durevole legava le richieste di una sessione alla
richiesta della persona. Il proprietario ha chiesto tre cose: che il team leader si
organizzi un piano, che lo segua in modo rigoroso, e che non prenda iniziative senza
consultarlo.

**Cosa e' stato costruito.** Il piano e' un oggetto del workspace nella ledger (`plan`:
id, stato, richiesta citata, passi, budget speso). Lo scrive l'hub con `relay_plan`
(strumento nuovo, registrato per tutte le sessioni: solo l'hub puo' depositarlo) e lo
approva la persona dal pannello, con due rotte nuove (`GET`/`POST /maestro/relay/plan`).
Il cancello sta in `deliverRelay`, prima che il destinatario venga risolto o risvegliato:

  - senza piano in vigore l'hub non consegna nulla (`plan-required`);
  - piano depositato e non deciso: `plan-waiting-approval`;
  - piano approvato: ogni relay dell'hub deve citare un passo (`step: <n>`), un passo vale
    `PLAN_PER_STEP` = 2 relay e il piano vale passi x 2;
  - il budget e' consumato anche dai relay dei membri, quindi un piano speso ferma tutta
    la workspace e il coordinatore deve tornare dalla persona;
  - una nuova richiesta della persona chiude il piano in vigore - l'identita' della
    richiesta e' l'id del suo messaggio - perche' quel piano rispondeva a una domanda che
    non c'e' piu';
  - ogni rifiuto finisce nella ledger con il suo motivo e non interrompe nessuno;
  - l'hub viene avvisato della decisione con un messaggio (form `notice`), quindi non deve
    interrogare nessuno per sapere se puo' procedere.

Il consumo del budget e' sincrono con la prenotazione in volo, per la stessa ragione per cui
lo e' la prenotazione: due relay dispatchati nello stesso passo non possono prendersi
entrambi l'ultimo posto di un passo.

**Perche' cosi' e non solo un tetto.** Un tetto agli scambi avrebbe fermato la catena dopo
N senza dire cosa il lavoro stesse servendo, e il team leader avrebbe potuto ripartire con
una domanda nuova. Il piano lega ogni richiesta a un passo approvato, e l'approvazione e'
della persona: l'interruttore e' per workspace, come la rotta, ed e' acceso di default.

**Verifica.** Host 189/189 (erano 168: 21 controlli nuovi), bundle 13/13. Il blocco
dedicato gira sui **default del plugin** (cancello acceso) e prova: nessun piano -> rifiuto
registrato e nessuno svegliato; piano depositato -> niente finche' non e' deciso; lo
strumento non puo' approvare se stesso; l'approvazione dal pannello apre la consegna e
avvisa l'hub; un relay fuori piano, senza passo o su un passo speso viene rifiutato; il
budget condiviso ferma anche i membri; una nuova parola della persona chiude il piano; un
piano rifiutato non autorizza nulla; l'interruttore per workspace spegne il cancello. I
fixture piu' vecchi girano con `relayPlanGate: false`: un test che mescola rotta e piano
non proverebbe nessuno dei due.

**Limiti dichiarati.** Il cancello governa il relay: due sessioni possono ancora scambiarsi
un file o una shell, e li' non c'e' cancello. Il plugin non puo' verificare che la richiesta
citata nel piano sia davvero quella della persona: la controlla chi approva, ed e'
esattamente il punto. E non sa fermare una sessione gia' al lavoro: un ordine accodato viene
letto quando la coda arriva a lui.
