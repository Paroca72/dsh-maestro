/**
 * Maestro — additional working directories per session (Client half).
 *
 * Two slot entries share one module-scoped store:
 *  - a compact control in the composer tool row, which knows its `sessionId`;
 *  - the panel itself in `shell.overlay`, the frame-wide layer the composer cannot
 *    clip, positioned near the control that opened it.
 *
 * All state lives on the Host; this half only reads and writes the route the Host
 * half registers, so a reload loses nothing. No Harness Client package is imported:
 * React arrives from the browser module table.
 */
window.__ModuleLoader__.load({
  id: 'dsh-maestro',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'maestro'
    const ROUTE = '/maestro/session-directories'
    const ACTION_ROUTE = '/maestro/session-directories/working-directory'
    const PANEL_WIDTH = 380
    const PANEL_MIN_WIDTH = 240
    const LIST_MAX_HEIGHT = 240

    const DICTS = {
      en: {
        'control.title': 'Working directories',
        'control.label': 'Directories',
        'panel.subtitle': 'Extra directories this session may write in.',
        'action.add': 'Add directory…',
        'action.addManual': 'Add',
        'action.remove': 'Remove',
        'action.close': 'Close',
        'action.cancel': 'Cancel',
        'action.working': 'Work here',
        'action.workingTitle': 'Make this the working directory of this session',
        'state.workingDirectory': 'working directory',
        'state.workingSet': 'The session now works in that directory.',
        'panel.workingHint': 'Relative paths resolve in the working directory.',
        'manual.label': 'Absolute path',
        'mode.write': 'Workspace write: the listed directories are writable for this session.',
        'mode.full': 'Full access: everything is already writable, so those directories change nothing.',
        'mode.readonly': 'Read only: those directories grant nothing. Switch this session to Workspace write to use them.',
        'mode.offline': 'This session is not running. The list applies when it starts.',
        'mode.unknown': 'The access mode could not be read.',
        'state.loading': 'Loading…',
        'state.empty': 'No additional directories.',
        'state.missing': 'missing on disk',
        'state.limit': 'At most {n} directories per session.',
        'state.limitReached': 'The limit is reached: remove a directory first.',
        'state.duplicate': 'That directory is already in the list.',
        'state.storeProblem': 'Editing is closed because the saved list cannot be read:',
        'error.noSession': 'No session selected.',
        'error.body': 'The Harness answered with an unexpected response. Reopen this panel and try again.',
        'error.http': 'The Harness refused the request (status {status}).',
      },
      it: {
        'control.title': 'Directory di lavoro',
        'control.label': 'Directory',
        'panel.subtitle': 'Directory aggiuntive in cui questa sessione può scrivere.',
        'action.add': 'Aggiungi directory…',
        'action.addManual': 'Aggiungi',
        'action.remove': 'Rimuovi',
        'action.close': 'Chiudi',
        'action.cancel': 'Annulla',
        'action.working': 'Lavora qui',
        'action.workingTitle': 'Rendi questa la directory di lavoro di questa sessione',
        'state.workingDirectory': 'directory di lavoro',
        'state.workingSet': 'La sessione ora lavora in quella directory.',
        'panel.workingHint': 'I percorsi relativi si risolvono nella directory di lavoro.',
        'manual.label': 'Percorso assoluto',
        'mode.write': 'Workspace write: le directory elencate sono scrivibili per questa sessione.',
        'mode.full': 'Full access: è già tutto scrivibile, quindi queste directory non cambiano nulla.',
        'mode.readonly': 'Read only: queste directory non concedono nulla. Porta la sessione in Workspace write per usarle.',
        'mode.offline': 'Questa sessione non è in esecuzione. L\'elenco si applica all\'avvio.',
        'mode.unknown': 'Non è stato possibile leggere la modalità di accesso.',
        'state.loading': 'Caricamento…',
        'state.empty': 'Nessuna directory aggiuntiva.',
        'state.missing': 'assente su disco',
        'state.limit': 'Al massimo {n} directory per sessione.',
        'state.limitReached': 'Limite raggiunto: rimuovi prima una directory.',
        'state.duplicate': 'Questa directory è già nell\'elenco.',
        'state.storeProblem': 'Modifiche chiuse perché l\'elenco salvato non è leggibile:',
        'error.noSession': 'Nessuna sessione selezionata.',
        'error.body': 'Il servizio ha risposto in modo inatteso. Riapri questo pannello e riprova.',
        'error.http': 'Il servizio ha rifiutato la richiesta (stato {status}).',
      },
    }

    /** Styles are component-local React elements, so unmounting removes them. */
    const CSS = `
.maestro-control {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 28px;
  padding: 0 8px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
  font: inherit;
  line-height: 1;
}
.maestro-control:hover, .maestro-control.is-open {
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
}
.maestro-control.is-error { color: var(--dsw-alias-state-error-primary); }
.maestro-control:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 1px;
}
.maestro-count {
  min-width: 16px;
  padding: 0 4px;
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1);
  border: 1px solid var(--dsw-alias-border-l1);
  color: var(--dsw-alias-label-primary);
  font-size: 11px;
  line-height: 15px;
  text-align: center;
}
.maestro-label { font-size: 12px; }
.maestro-overlay { pointer-events: none; }
.maestro-backdrop { position: fixed; inset: 0; pointer-events: auto; }
.maestro-panel {
  position: fixed;
  box-sizing: border-box;
  pointer-events: auto;
  overflow-y: auto;
  padding: 12px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 12px;
  background: var(--dsw-alias-bg-overlay);
  color: var(--dsw-alias-label-primary);
  box-shadow: 0 8px 24px color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent);
  font-size: 13px;
}
.maestro-panel:focus { outline: none; }
.maestro-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.maestro-title { font-weight: 600; }
.maestro-close {
  border: none; background: transparent; color: var(--dsw-alias-label-secondary);
  cursor: pointer; font: inherit; padding: 2px 4px; border-radius: 6px;
}
.maestro-close:hover { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.maestro-subtitle { margin-top: 2px; color: var(--dsw-alias-label-secondary); font-size: 12px; }
.maestro-note { margin-top: 8px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.maestro-note.ok { color: var(--dsw-alias-state-success-primary); }
.maestro-note.warn { color: var(--dsw-alias-state-warn-primary); }
.maestro-list { margin: 10px 0 0; padding: 0; list-style: none; overflow-y: auto; }
.maestro-row {
  display: flex; align-items: center; gap: 8px;
  padding: 6px 8px; border-radius: 8px; background: var(--dsw-alias-bg-layer-2);
}
.maestro-row + .maestro-row { margin-top: 6px; }
.maestro-path {
  flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px;
}
.maestro-missing { color: var(--dsw-alias-state-warn-primary); font-size: 11px; }
.maestro-remove {
  border: none; background: transparent; color: var(--dsw-alias-label-secondary);
  cursor: pointer; font: inherit; font-size: 12px; padding: 2px 6px; border-radius: 6px;
}
.maestro-remove:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); }
.maestro-remove:disabled { opacity: 0.5; cursor: default; }
.maestro-empty { margin-top: 10px; color: var(--dsw-alias-label-secondary); font-size: 12px; }
.maestro-foot { margin-top: 10px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.maestro-action {
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary);
  cursor: pointer; font: inherit; font-size: 12px; padding: 5px 10px;
}
.maestro-action:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2); }
.maestro-action:disabled { opacity: 0.5; cursor: default; }
.maestro-action:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.maestro-action.is-primary {
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 55%, var(--dsw-alias-border-l2));
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 12%, var(--dsw-alias-bg-layer-1));
  color: var(--dsw-alias-brand-primary);
}
.maestro-action.is-primary:hover:not(:disabled) {
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 20%, var(--dsw-alias-bg-layer-1));
}
.maestro-action.is-quiet { border-color: transparent; background: transparent; color: var(--dsw-alias-label-secondary); }
.maestro-action.is-quiet:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); }
.maestro-input {
  flex: 1; min-width: 140px; box-sizing: border-box; padding: 5px 8px;
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary);
  font: inherit; font-size: 12px;
}
/* A labelled choice inside one of the window's sections: the label on its own line, the
   control under it at the width of the column. */
.maestro-field { display: flex; flex-direction: column; gap: 6px; margin-top: 12px; }
.maestro-field-label { color: var(--dsw-alias-label-primary); font-size: 12px; }
.maestro-select {
  box-sizing: border-box; width: 100%; padding: 6px 8px;
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary);
  font: inherit; font-size: 12px;
}
.maestro-select:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.maestro-working { color: var(--dsw-alias-state-success-primary); font-size: 11px; white-space: nowrap; }
.maestro-error { margin-top: 8px; color: var(--dsw-alias-state-error-primary); font-size: 12px; }
.maestro-limit { margin-top: 6px; color: var(--dsw-alias-label-secondary); font-size: 11px; }

/* The relay window: one opaque, centred dialog over a scrim. The overlay token
   alone can be translucent, so it is laid over an opaque base to read as a
   window rather than as a wash over whatever is behind it. */
.maestro-scrim {
  position: fixed; inset: 0; z-index: 80;
  pointer-events: auto;
  background: color-mix(in srgb, #000000 38%, transparent);
}
.maestro-dialog {
  position: fixed; z-index: 81;
  top: 50%; left: 50%; transform: translate(-50%, -50%);
  display: flex; flex-direction: column;
  box-sizing: border-box;
  width: 560px; max-width: calc(100vw - 40px);
  max-height: min(760px, calc(100vh - 40px));
  pointer-events: auto;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 14px;
  background-color: var(--dsw-alias-bg-base);
  background-image: linear-gradient(var(--dsw-alias-bg-overlay), var(--dsw-alias-bg-overlay));
  color: var(--dsw-alias-label-primary);
  box-shadow: 0 24px 64px color-mix(in srgb, #000000 32%, transparent);
  font-size: 13px;
}
.maestro-dialog:focus { outline: none; }
.maestro-dialog-head { display: flex; align-items: flex-start; gap: 12px; padding: 16px 18px 10px; }
.maestro-dialog-titles { flex: 1; min-width: 0; }
.maestro-dialog-title { font-size: 15px; font-weight: 600; }
.maestro-dialog-sub { margin-top: 3px; color: var(--dsw-alias-label-secondary); font-size: 12px; }
.maestro-dialog-alerts { padding: 0 18px; }
.maestro-dialog-body { flex: 1; min-height: 0; overflow-y: auto; padding: 0 18px 10px; }
.maestro-dialog-foot {
  display: flex; align-items: center; justify-content: flex-end; gap: 8px;
  padding: 12px 18px;
  border-top: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
  border-radius: 0 0 13px 13px;
}
.maestro-section { margin-top: 14px; color: var(--dsw-alias-label-secondary); font-size: 12px; font-weight: 600; }
.maestro-hint { margin-top: 4px; color: var(--dsw-alias-label-secondary); font-size: 12px; }
.maestro-section + .maestro-empty, .maestro-section + .maestro-peers, .maestro-section + .maestro-ledger { margin-top: 8px; }
.maestro-peers, .maestro-ledger { margin: 0; padding: 0; list-style: none; }
.maestro-peer {
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-1);
}
.maestro-peer.is-hub {
  border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 45%, var(--dsw-alias-border-l1));
  background: color-mix(in srgb, var(--dsw-alias-brand-primary) 7%, var(--dsw-alias-bg-layer-1));
}
.maestro-peer + .maestro-peer { margin-top: 8px; }
.maestro-peer-head { display: flex; align-items: center; gap: 8px; cursor: pointer; }
.maestro-peer-radio { flex: none; margin: 0; cursor: pointer; }
.maestro-peer-name {
  flex: 1; min-width: 0; display: flex; align-items: center; gap: 6px; overflow: hidden;
}
.maestro-peer-title {
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-weight: 600;
}
.maestro-peer-marker { flex: none; color: var(--dsw-alias-brand-primary); font-weight: 600; }
.maestro-peer-id {
  flex: none; color: var(--dsw-alias-label-secondary);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px;
}
.maestro-chip {
  flex: none; padding: 1px 7px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 999px;
  color: var(--dsw-alias-label-secondary); font-size: 11px; white-space: nowrap;
}
.maestro-chip.is-open {
  color: var(--dsw-alias-state-success-primary);
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 40%, var(--dsw-alias-border-l1));
}
.maestro-peer-hub {
  display: inline-flex; align-items: center; gap: 6px; margin-top: 8px;
  color: var(--dsw-alias-label-secondary); font-size: 12px; cursor: pointer;
}
.maestro-ledger-item {
  padding: 8px 10px; border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 8px; background: var(--dsw-alias-bg-layer-1);
}
.maestro-ledger-item + .maestro-ledger-item { margin-top: 6px; }
.maestro-ledger-head { display: flex; align-items: baseline; gap: 8px; font-size: 12px; }
.maestro-ledger-from { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.maestro-ledger-text { margin-top: 4px; color: var(--dsw-alias-label-secondary); font-size: 12px; overflow-wrap: anywhere; }
/* Sections: one at a time. Deciding, choosing, reading the traffic and configuring
   the workspace used to share one scroll, which is what made the window a wall. */
.maestro-tabs {
  display: flex; align-items: center; gap: 2px;
  padding: 0 12px; border-bottom: 1px solid var(--dsw-alias-border-l1);
}
.maestro-tab {
  position: relative; display: inline-flex; align-items: center; gap: 6px;
  border: none; background: transparent; color: var(--dsw-alias-label-secondary);
  font: inherit; font-size: 12px; padding: 8px 9px; cursor: pointer;
  border-radius: 8px 8px 0 0;
}
.maestro-tab:hover { background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); }
.maestro-tab.is-active {
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-layer-1);
  box-shadow: inset 0 -2px 0 var(--dsw-alias-brand-primary);
}
.maestro-tab:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: -2px; }
.maestro-dot { flex: none; width: 5px; height: 5px; border-radius: 50%; background: var(--dsw-alias-brand-primary); }
.maestro-relay-pane { padding-top: 10px; }
.maestro-relay-pane .maestro-peers, .maestro-relay-pane .maestro-ledger { margin-top: 8px; }
.maestro-section-hint { margin-left: 6px; font-weight: 400; }
.maestro-plan {
  margin-top: 4px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 10px;
  padding: 10px 12px 12px;
  background: var(--dsw-alias-bg-layer-1);
}
.maestro-plan-meta {
  display: flex; flex-wrap: wrap; align-items: center; gap: 2px 10px;
  margin-top: 4px; color: var(--dsw-alias-label-secondary); font-size: 11px;
}
/* The request folded to three lines: it is context, not the thing to read. */
.maestro-request {
  margin-top: 10px; padding: 8px 10px;
  border-left: 2px solid var(--dsw-alias-border-l2); border-radius: 0 8px 8px 0;
  background: var(--dsw-alias-bg-base);
}
.maestro-request-label { color: var(--dsw-alias-label-secondary); font-size: 11px; font-weight: 600; }
.maestro-request-text { margin-top: 4px; font-size: 12px; white-space: pre-wrap; overflow-wrap: anywhere; }
.maestro-request-text.is-clamped {
  display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3;
  overflow: hidden; white-space: normal;
}
.maestro-more {
  border: none; background: transparent; color: var(--dsw-alias-brand-primary);
  font: inherit; font-size: 11px; padding: 4px 0 0; cursor: pointer;
}
.maestro-more:hover { text-decoration: underline; }
/* A step is a row you open, not a paragraph you are handed: the plan stays a
   table of contents until the person asks for one step's detail. */
.maestro-step {
  margin-top: 6px; border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 8px; background: var(--dsw-alias-bg-base);
}
.maestro-step > summary, .maestro-decisions > summary {
  display: flex; align-items: center; gap: 8px;
  padding: 7px 9px; cursor: pointer; font-size: 12px; list-style: none;
}
.maestro-step > summary::-webkit-details-marker,
.maestro-decisions > summary::-webkit-details-marker { display: none; }
.maestro-step-caret {
  flex: none; color: var(--dsw-alias-label-secondary); font-size: 10px;
  transition: transform 120ms ease;
}
.maestro-step[open] > summary .maestro-step-caret,
.maestro-decisions[open] > summary .maestro-step-caret { transform: rotate(90deg); }
.maestro-step > summary:hover { background: var(--dsw-alias-bg-layer-1); border-radius: 8px; }
.maestro-step > summary:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: -2px; }
.maestro-step-n {
  flex: none; display: grid; place-items: center; width: 18px; height: 18px;
  border-radius: 50%; background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary); font-size: 10px;
}
.maestro-step-to {
  flex: none; max-width: 38%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-weight: 600;
}
.maestro-step-brief {
  flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  color: var(--dsw-alias-label-secondary);
}
.maestro-step-body {
  max-height: 220px; overflow-y: auto;
  padding: 2px 12px 10px 44px; color: var(--dsw-alias-label-secondary);
  font-size: 12px; white-space: pre-wrap; overflow-wrap: anywhere;
}
.maestro-plan-actions { display: flex; gap: 8px; margin-top: 10px; }
.maestro-decisions {
  margin-top: 12px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px;
}
.maestro-decisions-title {
  flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  color: var(--dsw-alias-label-secondary); font-size: 12px; font-weight: 600;
}
.maestro-decision-list { padding: 0 10px 10px; }
.maestro-decision { padding: 6px 0; border-top: 1px solid var(--dsw-alias-border-l1); }
.maestro-decision-q {
  font-size: 12px; display: -webkit-box; -webkit-box-orient: vertical;
  -webkit-line-clamp: 2; overflow: hidden;
}
.maestro-decision-a { margin-top: 2px; font-size: 12px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.maestro-decision.is-unseen .maestro-decision-q::before {
  content: ''; display: inline-block; width: 5px; height: 5px; border-radius: 50%;
  background: var(--dsw-alias-brand-primary); margin-right: 6px; vertical-align: middle;
}
`

    /** One folder with a plus: "this session, and more directories". */
    function FolderIcon() {
      return h('svg', {
        width: 16, height: 16, viewBox: '0 0 16 16', 'aria-hidden': 'true',
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.4,
        strokeLinecap: 'round', strokeLinejoin: 'round', style: { display: 'block' },
      }, [
        h('path', { key: 'folder', d: 'M1.75 4.25a1 1 0 0 1 1-1h3.1l1.2 1.5h6.2a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-10.5a1 1 0 0 1-1-1z' }),
        h('path', { key: 'plus', d: 'M8 7.4v3.2M6.4 9h3.2' }),
      ])
    }

    /**
     * The glyph of the workspace menu entry: two sessions exchanging a message.
     *
     * The menu renders whichever glyph its action names, so this is contributed
     * to the `contextMenu.icon` slot under the same key the action declares.
     * Straight strokes only: at 16px a hub-and-spokes mark collapses into a smudge.
     */
    function RelayGlyph(props) {
      const size = typeof props?.size === 'number' ? props.size : 16
      return h('svg', {
        width: size, height: size, viewBox: '0 0 16 16', 'aria-hidden': 'true',
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.4,
        strokeLinecap: 'round', strokeLinejoin: 'round',
        style: { display: 'block' },
      }, [
        h('path', { key: 'there', d: 'M2.4 5.6h9.8M10.2 3.8 12.2 5.6 10.2 7.4' }),
        h('path', { key: 'back', d: 'M13.6 10.4H3.8M5.8 8.6 3.8 10.4 5.8 12.2' }),
      ])
    }

    /**
     * One snapshot store shared by the control and the panel, so a mutation made
     * in the panel refreshes the count on the control.
     */
    function createStore() {
      let state = { open: null, revision: 0 }
      const listeners = new Set()
      const emit = () => {
        for (const listener of [...listeners]) listener()
      }
      return {
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        get() {
          return state
        },
        setOpen(open) {
          state = { open, revision: state.revision }
          emit()
        },
        bump() {
          state = { open: state.open, revision: state.revision + 1 }
          emit()
        },
      }
    }

    /** Subscribe to the store with the newest React that offers the hook. */
    function useSnapshot(store) {
      if (typeof React.useSyncExternalStore === 'function') {
        return React.useSyncExternalStore(store.subscribe, store.get, store.get)
      }
      const [snapshot, setSnapshot] = React.useState(store.get)
      React.useEffect(() => store.subscribe(() => setSnapshot(store.get())), [store])
      return snapshot
    }

    /**
     * Read one session's directories from the Host route.
     *
     * `idle` means there is no session to ask about yet — it is not a failure and
     * must not read as one.
     */
    function useDirectories(translate, sessionId, revision) {
      const [state, setState] = React.useState(sessionId ? { status: 'loading' } : { status: 'idle' })
      React.useEffect(() => {
        if (sessionId === undefined || sessionId === null || sessionId === '') {
          setState({ status: 'idle' })
          return undefined
        }
        let cancelled = false
        setState((current) => (current.status === 'ready' && current.sessionId === sessionId
          ? current
          : { status: 'loading', sessionId }))
        fetch(`${ROUTE}?sessionId=${encodeURIComponent(sessionId)}`, {
          headers: { accept: 'application/json' },
          cache: 'no-store',
        })
          .then(async (response) => {
            const body = await response.json().catch(() => null)
            if (cancelled) return
            if (body === null) throw new Error(translate('error.body'))
            if (response.ok !== true || body.ok !== true) {
              throw new Error(body?.error?.message ?? translate('error.http').replace('{status}', String(response.status)))
            }
            setState({ status: 'ready', sessionId, value: body.value })
          })
          .catch((error) => {
            if (!cancelled) setState({ status: 'error', sessionId, message: error?.message ?? String(error) })
          })
        return () => {
          cancelled = true
        }
      }, [translate, sessionId, revision])
      return state
    }

    /** The note that explains what the current access mode means here. */
    function accessNote(translate, value) {
      if (value.live !== true) return { tone: 'idle', text: translate('mode.offline') }
      if (value.mode === 'danger-full-access') return { tone: 'warn', text: translate('mode.full') }
      if (value.mode === 'read-only') return { tone: 'warn', text: translate('mode.readonly') }
      if (value.mode === 'workspace-write') return { tone: 'ok', text: translate('mode.write') }
      return { tone: 'idle', text: translate('mode.unknown') }
    }

    /** Strings of the relay panel, registered under the same namespace. */
    const RELAY_DICTS = {
      en: {
        'relay.menu': 'Maestro',
        'relay.title': 'Relay between sessions',
        'relay.subtitle': 'Choose the session the others coordinate through.',
        'relay.sessions': 'Sessions of this workspace',
        'relay.hint': 'The model addresses each session by its title, as shown here. Unless you choose one, the hub is the first session created in the workspace.',
        'relay.hub': 'Hub',
        'relay.open': 'open',
        'relay.closed': 'not open',
        'relay.save': 'Save',
        'relay.ledger': 'Recent relays',
        'relay.ledgerEmpty': 'No relay has been recorded in this workspace.',
        'relay.waiting': 'waiting',
        'relay.answered': 'answered',
        'relay.expired': 'expired',
        'relay.refused': 'refused',
        'relay.refusedWhy': 'Refused: the request did not go through the hub.',
        'relay.refusedPlan': 'Refused: no plan of yours was in force for this session.',
        'relay.refusedPlanStep': 'Refused: outside the plan you approved.',
        'relay.hubOnly': 'Route every relay through the hub',
        'relay.hubOnlyHint': 'Off, and two sessions may address each other directly.',
        'relay.planGate': 'The team leader must have your approval before it asks anything',
        'relay.planGateHint': 'On, it files a plan here and nothing is relayed until you approve it.',
        'relay.obedience': 'What the sessions may do on their own',
        'relay.obedience.strict': 'Only what the hub asks',
        'relay.obedience.balanced': 'They ask the hub, and decide the small things',
        'relay.obedience.free': 'They decide for themselves',
        'relay.obedienceHint': 'On the first, a session that is not the hub cannot start work of its own: it answers, and anything else goes back to the hub in its reply. The other two loosen that.',
        'relay.planCard': 'Where the plan is shown when you approve it',
        'relay.planCard.chat': 'In the card, in the conversation',
        'relay.planCard.sidebar': 'In the side panel',
        'relay.planCardHint': 'The card is where you are already answering: the plan and its buttons stay together. The side panel keeps the plan beside the conversation while you read it.',
        'relay.planPreselect': 'Start the plan card with Approve already chosen',
        'relay.planPreselectHint': 'On, authorizing the work is one Submit. Off, you pick Approve or Refuse first — the deliberate click this gate had before the choice existed.',
        'relay.plan': 'Plan',
        'relay.planNone': 'No plan in this workspace.',
        'relay.planRequest': 'What you asked',
        'relay.planBudget': 'relays spent',
        'relay.planSteps': 'Steps',
        'relay.planStepsHint': '— open a step to read it',
        'relay.planShowRequest': 'Show all',
        'relay.planHideRequest': 'Show less',
        'relay.tabs': 'Sections of this panel',
        'relay.tab.sessions': 'Sessions',
        'relay.tab.relays': 'Relays',
        'relay.tab.settings': 'Settings',
        'relay.saveHint': 'Save writes the hub and these switches for this workspace.',
        'relay.planNoDecisions': 'Nothing yet: the team leader has not decided anything on its own.',
        'relay.planApprove': 'Approve',
        'relay.planReject': 'Refuse',
        'relay.planClose': 'Close the plan',
        'relay.planByChat': 'authorized by you in the conversation',
        'relay.decisions': 'Decisions taken while you were not asked',
        'relay.planState.proposed': 'waiting for your approval',
        'relay.planState.approved': 'approved',
        'relay.planState.rejected': 'refused by you',
        'relay.planState.closed': 'closed',
      },
      it: {
        'relay.menu': 'Maestro',
        'relay.title': 'Relay tra sessioni',
        'relay.subtitle': 'Scegli la sessione attraverso cui le altre si coordinano.',
        'relay.sessions': 'Sessioni di questo workspace',
        'relay.hint': 'Il modello indirizza ogni sessione con il suo titolo, come lo vedi qui. Se non ne scegli una, l\'hub è la prima sessione creata nel workspace.',
        'relay.hub': 'Hub',
        'relay.open': 'aperta',
        'relay.closed': 'non aperta',
        'relay.save': 'Salva',
        'relay.ledger': 'Relay recenti',
        'relay.ledgerEmpty': 'Nessun relay registrato in questo workspace.',
        'relay.waiting': 'in attesa',
        'relay.answered': 'risposto',
        'relay.expired': 'scaduto',
        'relay.refused': 'rifiutato',
        'relay.refusedWhy': 'Rifiutato: la richiesta non passava dall\'hub.',
        'relay.refusedPlan': 'Rifiutato: per questa sessione non c\'era un piano tuo in vigore.',
        'relay.refusedPlanStep': 'Rifiutato: fuori dal piano che hai approvato.',
        'relay.hubOnly': 'Fai passare ogni relay dall\'hub',
        'relay.hubOnlyHint': 'Spento, due sessioni possono parlarsi direttamente.',
        'relay.planGate': 'Il team leader deve farti approvare prima di chiedere qualcosa',
        'relay.planGateHint': 'Acceso: prepara qui il piano, e finché non lo approvi non manda nulla.',
        'relay.obedience': 'Cosa possono fare le sessioni da sole',
        'relay.obedience.strict': 'Solo quello che chiede l\'hub',
        'relay.obedience.balanced': 'Chiedono all\'hub, e decidono le cose piccole',
        'relay.obedience.free': 'Decidono da sole',
        'relay.obedienceHint': 'Sul primo livello una sessione che non è l\'hub non può iniziare lavoro per conto suo: risponde, e il resto torna all\'hub nella sua risposta. Gli altri due livelli allentano questo vincolo.',
        'relay.planCard': 'Dove mostrare il piano quando lo approvi',
        'relay.planCard.chat': 'Nella card, in chat',
        'relay.planCard.sidebar': 'Nel pannello laterale',
        'relay.planCardHint': 'Nella card stai già rispondendo: il piano e i pulsanti restano insieme. Il pannello laterale tiene il piano accanto alla conversazione mentre lo leggi.',
        'relay.planPreselect': 'Apri la card del piano con Approva già selezionato',
        'relay.planPreselectHint': 'Acceso: autorizzare è un solo Invia. Spento: scegli prima tu tra Approva e Rifiuta — il click deliberato che questo cancello aveva prima.',
        'relay.plan': 'Piano',
        'relay.planNone': 'Nessun piano in questo workspace.',
        'relay.planRequest': 'Cosa hai chiesto',
        'relay.planBudget': 'relay spesi',
        'relay.planSteps': 'Passi',
        'relay.planStepsHint': '— apri un passo per leggerlo',
        'relay.planShowRequest': 'Mostra tutto',
        'relay.planHideRequest': 'Mostra meno',
        'relay.tabs': 'Sezioni di questo pannello',
        'relay.tab.sessions': 'Sessioni',
        'relay.tab.relays': 'Relay',
        'relay.tab.settings': 'Impostazioni',
        'relay.saveHint': 'Salva scrive l\'hub e questi interruttori per questo workspace.',
        'relay.planNoDecisions': 'Ancora niente: il team leader non ha deciso nulla da solo.',
        'relay.planApprove': 'Approva',
        'relay.planReject': 'Rifiuta',
        'relay.planClose': 'Chiudi il piano',
        'relay.planByChat': 'autorizzato da te nella conversazione',
        'relay.decisions': 'Decisioni prese senza chiederti',
        'relay.planState.proposed': 'in attesa della tua approvazione',
        'relay.planState.approved': 'approvato',
        'relay.planState.rejected': 'rifiutato da te',
        'relay.planState.closed': 'chiuso',
      },
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const store = createStore()
        const dictionaries = {
          en: { ...DICTS.en, ...RELAY_DICTS.en },
          it: { ...DICTS.it, ...RELAY_DICTS.it },
        }
        let translate = (key) => DICTS.en[key] ?? key

        /**
         * Optional services belong to other fibers, which can apply after this one:
         * this half declares `slots` only. `ctx.inject` runs the body now or as soon
         * as the service exists, and re-runs it when that service changes, so a
         * profile without the service keeps the English fallback installed below
         * instead of losing the whole client half.
         */
        ctx.inject(['locale'], (scoped) => {
          const locale = scoped.get('locale')
          if (locale === undefined || typeof locale.register !== 'function' || typeof locale.bind !== 'function') return
          const disposers = []
          for (const [id, dictionary] of Object.entries(dictionaries)) {
            disposers.push(locale.register(NS, id, dictionary))
          }
          const bound = locale.bind(NS)
          translate = (key) => {
            const value = bound(key)
            return typeof value === 'string' && value !== '' ? value : (DICTS.en[key] ?? key)
          }
          scoped.effect(() => () => {
            for (const dispose of disposers) dispose()
            translate = (key) => DICTS.en[key] ?? key
          }, 'maestro: locale dictionaries')
        })

        /** Replace the whole list on the Host and refresh both entries. */
        async function put(sessionId, dirs) {
          const response = await fetch(ROUTE, {
            method: 'PUT',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ sessionId, dirs }),
          })
          const body = await response.json().catch(() => null)
          if (body === null) throw new Error(translate('error.body'))
          if (response.ok !== true || body.ok !== true) {
            throw new Error(body?.error?.message ?? translate('error.http').replace('{status}', String(response.status)))
          }
          store.bump()
          return body.value
        }

        function Control(props) {
          const sessionId = props.sessionId
          const snapshot = useSnapshot(store)
          const state = useDirectories(translate, sessionId, snapshot.revision)
          const isOpen = snapshot.open !== null && snapshot.open.sessionId === sessionId
          const count = state.status === 'ready' ? state.value.dirs.length : 0
          const failed = state.status === 'error'
          const title = failed
            ? `${translate('control.title')} — ${state.message}`
            : translate('control.title')
          return h('div', { className: 'maestro-root' }, [
            h('style', { key: 'style' }, CSS),
            h('button', {
              key: 'button',
              type: 'button',
              className: `maestro-control${isOpen ? ' is-open' : ''}${failed ? ' is-error' : ''}`,
              title,
              'aria-label': title,
              'aria-haspopup': 'dialog',
              'aria-expanded': isOpen ? 'true' : 'false',
              onClick: (event) => {
                if (isOpen) {
                  store.setOpen(null)
                  return
                }
                const rect = event.currentTarget.getBoundingClientRect()
                store.setOpen({
                  sessionId,
                  anchor: { element: event.currentTarget, left: rect.left, top: rect.top },
                })
              },
            }, [
              h(FolderIcon, { key: 'icon' }),
              h('span', { key: 'label', className: 'maestro-label' }, translate('control.label')),
              count > 0 ? h('span', { key: 'count', className: 'maestro-count' }, String(count)) : null,
            ]),
          ])
        }

        function Panel() {
          const snapshot = useSnapshot(store)
          const open = snapshot.open
          const sessionId = open === null ? null : open.sessionId
          const state = useDirectories(translate, sessionId, snapshot.revision)
          const [busy, setBusy] = React.useState(false)
          const [error, setError] = React.useState(null)
          const [notice, setNotice] = React.useState(null)
          const [manual, setManual] = React.useState(false)
          const [draft, setDraft] = React.useState('')
          const [, relayout] = React.useState(0)
          const panel = React.useRef(null)
          const writing = React.useRef(false)

          // A panel opened for another session must not inherit this one's error,
          // half-typed path or manual mode.
          React.useEffect(() => {
            setError(null)
            setNotice(null)
            setManual(false)
            setDraft('')
          }, [sessionId])

          // Closing the panel abandons a half-finished choice.
          React.useEffect(() => {
            if (open !== null) return
            setManual(false)
            setDraft('')
            setError(null)
            setNotice(null)
          }, [open])

          React.useEffect(() => {
            if (open === null) return undefined
            const onKeyDown = (event) => {
              if (event.key === 'Escape') {
                event.stopPropagation()
                store.setOpen(null)
                return
              }
              if (event.key !== 'Tab') return
              const node = panel.current
              if (node === null || node === undefined) return
              const focusable = node.querySelectorAll('button:not([disabled]), input:not([disabled])')
              if (focusable.length === 0) return
              const first = focusable[0]
              const last = focusable[focusable.length - 1]
              if (node.contains(document.activeElement) !== true) {
                event.preventDefault()
                first.focus()
                return
              }
              if (event.shiftKey && document.activeElement === first) {
                event.preventDefault()
                last.focus()
                return
              }
              if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault()
                first.focus()
              }
            }
            const onResize = () => relayout((value) => value + 1)
            document.addEventListener('keydown', onKeyDown)
            window.addEventListener('resize', onResize)
            const node = panel.current
            if (node !== null && node !== undefined && typeof node.focus === 'function') node.focus()
            const anchor = open.anchor.element
            return () => {
              document.removeEventListener('keydown', onKeyDown)
              window.removeEventListener('resize', onResize)
              // Closing removes the focused node: hand focus back to the control.
              if (anchor !== null && anchor !== undefined && anchor.isConnected === true && typeof anchor.focus === 'function') {
                anchor.focus()
              }
            }
          }, [open])

          if (open === null) return null

          const value = state.status === 'ready' ? state.value : null
          const paths = value === null ? [] : value.dirs.map((entry) => entry.path)
          const workingDirectory = value !== null && typeof value.projectRoot === 'string' ? value.projectRoot : null
          // Without the current list a write would replace data the panel never
          // read, so editing stays closed until the Host has answered.
          const closedForReading = value === null || typeof value.storeProblem === 'string'
          const atLimit = value !== null && value.limit !== undefined && value.dirs.length >= value.limit
          const note = value === null ? null : accessNote(translate, value)

          const anchor = open.anchor.element
          const rect = anchor !== null && anchor !== undefined && anchor.isConnected === true
            ? anchor.getBoundingClientRect()
            : { left: open.anchor.left, top: open.anchor.top }
          const viewportWidth = typeof window === 'undefined' ? 1024 : window.innerWidth
          const viewportHeight = typeof window === 'undefined' ? 768 : window.innerHeight
          const width = Math.max(PANEL_MIN_WIDTH, Math.min(PANEL_WIDTH, viewportWidth - 16))
          const left = Math.max(8, Math.min(rect.left, viewportWidth - width - 8))
          const bottom = Math.max(8, viewportHeight - rect.top + 8)

          const submit = async (next, { added } = {}) => {
            if (writing.current) return
            writing.current = true
            setBusy(true)
            setError(null)
            setNotice(null)
            try {
              const result = await put(open.sessionId, next)
              if (added !== undefined && result.dirs.length === paths.length) {
                setNotice(translate('state.duplicate'))
              }
              setManual(false)
              setDraft('')
              const node = panel.current
              if (node !== null && node !== undefined && typeof node.focus === 'function') node.focus()
            } catch (failure) {
              setError(failure?.message ?? String(failure))
            } finally {
              writing.current = false
              setBusy(false)
            }
          }

          /**
           * Make one directory the session's working directory: relative paths
           * then resolve there. Permissions do not change — the write boundary
           * stays the session's original project.
           */
          const setWorking = async (path) => {
            if (writing.current) return
            writing.current = true
            setBusy(true)
            setError(null)
            setNotice(null)
            try {
              const response = await fetch(ACTION_ROUTE, {
                method: 'POST',
                headers: { 'content-type': 'application/json', accept: 'application/json' },
                body: JSON.stringify({ sessionId: open.sessionId, path }),
              })
              const body = await response.json().catch(() => null)
              if (body === null) throw new Error(translate('error.body'))
              if (response.ok !== true || body.ok !== true) {
                throw new Error(body?.error?.message ?? translate('error.http').replace('{status}', String(response.status)))
              }
              setNotice(translate('state.workingSet'))
              store.bump()
            } catch (failure) {
              setError(failure?.message ?? String(failure))
            } finally {
              writing.current = false
              setBusy(false)
            }
          }

          const workspace = ctx.get('uiWorkspace')
          const pickNatively = workspace !== undefined && typeof workspace.pickDirectory === 'function'
            ? workspace.pickDirectory.bind(workspace)
            : null

          /**
           * Add: hand the choice to the system chooser, which reaches every drive.
           *
           * It takes no start directory, so the session's own directory plays no
           * part here. A host without that chooser, or a chooser that fails, opens
           * the field for an absolute path instead of leaving the user stuck.
           */
          const add = async () => {
            setError(null)
            setNotice(null)
            if (pickNatively === null) {
              setManual(true)
              return
            }
            let picked = null
            try {
              picked = await pickNatively()
            } catch (failure) {
              setError(failure?.message ?? String(failure))
              setManual(true)
              return
            }
            if (typeof picked === 'string' && picked !== '') {
              await submit([...paths, picked], { added: picked })
            }
          }

          const rows = state.status === 'ready'
            ? (value.dirs.length === 0
              ? [h('li', { key: 'empty', className: 'maestro-empty' }, translate('state.empty'))]
              : value.dirs.map((entry) => h('li', { key: entry.path, className: 'maestro-row' }, [
                h('span', { key: 'path', className: 'maestro-path', title: entry.path }, entry.path),
                entry.exists === false
                  ? h('span', { key: 'missing', className: 'maestro-missing' }, translate('state.missing'))
                  : null,
                workingDirectory === entry.path
                  ? h('span', { key: 'working', className: 'maestro-working' }, translate('state.workingDirectory'))
                  : h('button', {
                    key: 'work',
                    type: 'button',
                    className: 'maestro-remove',
                    disabled: busy || closedForReading,
                    title: translate('action.workingTitle'),
                    'aria-label': `${translate('action.working')} ${entry.path}`,
                    onClick: () => {
                      void setWorking(entry.path)
                    },
                  }, translate('action.working')),
                h('button', {
                  key: 'remove',
                  type: 'button',
                  className: 'maestro-remove',
                  disabled: busy || closedForReading,
                  'aria-label': `${translate('action.remove')} ${entry.path}`,
                  onClick: () => {
                    void submit(paths.filter((path) => path !== entry.path))
                  },
                }, translate('action.remove')),
              ])))
            : [h('li', {
              key: 'pending',
              className: 'maestro-empty',
            }, state.status === 'error' ? state.message : translate('state.loading'))]

          return h('div', { className: 'maestro-overlay' }, [
            h('style', { key: 'style' }, CSS),
            h('div', {
              key: 'backdrop',
              className: 'maestro-backdrop',
              onMouseDown: () => store.setOpen(null),
            }),
            h('div', {
              key: 'panel',
              ref: panel,
              className: 'maestro-panel',
              role: 'dialog',
              'aria-modal': 'true',
              'aria-label': translate('control.title'),
              tabIndex: -1,
              style: { left, bottom, width, maxHeight: Math.max(160, viewportHeight - 24) },
            }, [
              h('div', { key: 'head', className: 'maestro-head' }, [
                h('span', { key: 'title', className: 'maestro-title' }, translate('control.title')),
                h('button', {
                  key: 'close',
                  type: 'button',
                  className: 'maestro-close',
                  onClick: () => store.setOpen(null),
                }, translate('action.close')),
              ]),
              h('div', { key: 'subtitle', className: 'maestro-subtitle' }, translate('panel.subtitle')),
              note === null ? null : h('div', { key: 'note', className: `maestro-note ${note.tone}` }, note.text),
              h('ul', {
                key: 'list',
                className: 'maestro-list',
                style: { maxHeight: LIST_MAX_HEIGHT },
              }, rows),
              value !== null && value.dirs.length > 0
                ? h('div', { key: 'hint', className: 'maestro-limit' }, translate('panel.workingHint'))
                : null,
              h('div', { key: 'foot', className: 'maestro-foot' }, [
                manual
                  ? h('input', {
                    key: 'input',
                    className: 'maestro-input',
                    type: 'text',
                    value: draft,
                    autoFocus: true,
                    placeholder: translate('manual.label'),
                    'aria-label': translate('manual.label'),
                    onChange: (event) => setDraft(event.target.value),
                    onKeyDown: (event) => {
                      if (event.key === 'Enter' && draft.trim() !== '') {
                        void submit([...paths, draft.trim()], { added: draft.trim() })
                      }
                    },
                  })
                  : h('button', {
                    key: 'add',
                    type: 'button',
                    className: 'maestro-action is-primary',
                    disabled: busy || closedForReading || atLimit,
                    title: atLimit ? translate('state.limitReached') : undefined,
                    onClick: () => {
                      void add()
                    },
                  }, translate('action.add')),
                manual
                  ? h('button', {
                    key: 'confirm',
                    type: 'button',
                    className: 'maestro-action is-primary',
                    disabled: busy || closedForReading || atLimit || draft.trim() === '',
                    onClick: () => {
                      void submit([...paths, draft.trim()], { added: draft.trim() })
                    },
                  }, translate('action.addManual'))
                  : null,
                value !== null && value.limit !== undefined
                  ? h('span', {
                    key: 'limit',
                    className: 'maestro-limit',
                  }, atLimit
                    ? translate('state.limitReached')
                    : translate('state.limit').replace('{n}', String(value.limit)))
                  : null,
              ]),
              notice === null ? null : h('div', { key: 'notice', className: 'maestro-note' }, notice),
              error !== null ? h('div', { key: 'error', className: 'maestro-error' }, error) : null,
              value !== null && typeof value.storeProblem === 'string'
                ? h('div', { key: 'store', className: 'maestro-error' }, `${translate('state.storeProblem')} ${value.storeProblem}`)
                : null,
            ]),
          ])
        }

        // ------------------------------------------------------- relay panel
        const RELAY_PEERS = '/maestro/relay/peers'
        const RELAY_CONFIG = '/maestro/relay/config'
        const RELAY_PLAN = '/maestro/relay/plan'
        const RELAY_LEDGER = '/maestro/relay/ledger'

        /**
         * The menu entry's icon: the action carries a descriptor naming this key,
         * and the `contextMenu.icon` row below draws the glyph that key selects.
         * A bare string there is ignored — the field takes `{ key }` (or `{ src }`).
         */
        const MENU_ICON = 'maestro.relay'

        /** Which workspace the panel is showing, shared with the menu entry. */
        const relayView = { current: null, listeners: new Set() }

        function relayOpen(next) {
          relayView.current = next
          for (const listener of relayView.listeners) listener()
        }

        /** Read one relay route, reporting the Host's own message on refusal. */
        async function relayGet(url) {
          const response = await fetch(url, { headers: { accept: 'application/json' } })
          const body = await response.json().catch(() => null)
          if (body === null) throw new Error(translate('error.body'))
          if (response.ok !== true || body.ok !== true) {
            throw new Error(body?.error?.message ?? translate('error.http').replace('{status}', String(response.status)))
          }
          return body.value
        }

        /** Write the workspace's relay configuration. */
        async function relayPut(payload) {
          const response = await fetch(RELAY_CONFIG, {
            method: 'PUT',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify(payload),
          })
          const body = await response.json().catch(() => null)
          if (body === null) throw new Error(translate('error.body'))
          if (response.ok !== true || body.ok !== true) {
            throw new Error(body?.error?.message ?? translate('error.http').replace('{status}', String(response.status)))
          }
          return body.value
        }

        /**
         * Decide on the plan of one workspace.
         *
         * The panel route is the only writer, and the tool the model holds cannot
         * reach it: a plan is approved by the person or not at all.
         */
        async function relayDecide(payload) {
          const response = await fetch(RELAY_PLAN, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify(payload),
          })
          const body = await response.json().catch(() => null)
          if (body === null) throw new Error(translate('error.body'))
          if (response.ok !== true || body.ok !== true) {
            throw new Error(body?.error?.message ?? translate('error.http').replace('{status}', String(response.status)))
          }
          return body.value
        }

        /**
         * The id tail that tells two same-titled sessions apart: a session id is
         * `session-<uuid>`, so the prefix carries no information on its own.
         */
        function shortSessionId(sessionId) {
          const parts = String(sessionId ?? '').split('-')
          return (parts[0] === 'session' ? parts.slice(1) : parts).slice(0, 2).join('-')
        }

        /** The panel: choose the hub of one workspace and read its ledger. */
        function RelayPanel() {
          const [open, setOpen] = React.useState(relayView.current)
          const [view, setView] = React.useState({
            status: 'idle',
            peers: [],
            hub: null,
            hubOnly: true,
            planGate: true,
            // How far a sibling may go on its own: the workspace's own level, else the
            // deployment default, which is the strict one.
            obedience: 'strict',
            // Where the review card shows the plan: the card in the conversation, or the
            // platform's side panel. The deployment default is the card.
            planCard: 'chat',
            // Whether the plan card starts with the approve option chosen, as the deployment
            // default does.
            planPreselect: true,
            plan: null,
            decisions: [],
            problem: null,
            relays: [],
            busy: false,
            error: null,
          })
          // Which section is open, and whether the request is unfolded: both belong to
          // the window, not to the store, and both go back to their start on reopening.
          const [tab, setTab] = React.useState('sessions')
          const [requestOpen, setRequestOpen] = React.useState(false)

          const dialog = React.useRef(null)

          React.useEffect(() => {
            const listener = () => setOpen(relayView.current)
            relayView.listeners.add(listener)
            return () => { relayView.listeners.delete(listener) }
          }, [])

          // Escape closes the window and Tab stays inside it, as in the panel.
          React.useEffect(() => {
            if (open === null) return undefined
            const onKeyDown = (event) => {
              if (event.key === 'Escape') {
                event.stopPropagation()
                relayOpen(null)
                return
              }
              if (event.key !== 'Tab') return
              const node = dialog.current
              if (node === null || node === undefined) return
              const focusable = node.querySelectorAll('button:not([disabled]), input:not([disabled])')
              if (focusable.length === 0) return
              const first = focusable[0]
              const last = focusable[focusable.length - 1]
              if (node.contains(document.activeElement) !== true) {
                event.preventDefault()
                first.focus()
                return
              }
              if (event.shiftKey && document.activeElement === first) {
                event.preventDefault()
                last.focus()
                return
              }
              if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault()
                first.focus()
              }
            }
            document.addEventListener('keydown', onKeyDown)
            const node = dialog.current
            if (node !== null && node !== undefined && typeof node.focus === 'function') node.focus()
            return () => document.removeEventListener('keydown', onKeyDown)
          }, [open])

          const workspaceId = open === null ? null : open.workspaceId
          const nonce = open === null ? 0 : open.nonce

          React.useEffect(() => {
            if (workspaceId === null) return undefined
            let cancelled = false
            setTab('sessions')
            setRequestOpen(false)
            setView((current) => ({ ...current, status: 'loading', error: null }))
            void (async () => {
              try {
                const query = '?workspaceId=' + encodeURIComponent(workspaceId)
                const [peers, config, plan, ledger] = await Promise.all([
                  relayGet(RELAY_PEERS + query),
                  relayGet(RELAY_CONFIG + query),
                  relayGet(RELAY_PLAN + query),
                  relayGet(RELAY_LEDGER + query + '&limit=20'),
                ])
                if (cancelled) return
                setView({
                  status: 'ready',
                  peers: peers.peers,
                  hub: config.hub ?? null,
                  hubOnly: config.settings?.hubOnly !== false,
                  planGate: config.settings?.planGate !== false,
                  obedience: config.settings?.obedience ?? 'strict',
                  planCard: config.settings?.planCard ?? 'chat',
                  planPreselect: config.settings?.planPreselect !== false,
                  plan: plan.plan ?? null,
                  decisions: plan.decisions ?? [],
                  problem: peers.storeProblem ?? config.storeProblem ?? plan.storeProblem ?? null,
                  relays: ledger.relays ?? [],
                  busy: false,
                  error: null,
                })
              } catch (error) {
                if (!cancelled) {
                  setView((current) => ({ ...current, status: 'error', error: String(error?.message ?? error) }))
                }
              }
            })()
            return () => { cancelled = true }
          }, [workspaceId, nonce])

          /** Send the workspace's routing and its designated hub, then close. */
          async function save() {
            setView((current) => ({ ...current, busy: true, error: null }))
            try {
              await relayPut({
                workspaceId,
                hub: view.hub ?? null,
                // The workspace's own switches: the deployment defaults are the row config.
                settings: { hubOnly: view.hubOnly === true, planGate: view.planGate === true, obedience: view.obedience, planCard: view.planCard, planPreselect: view.planPreselect === true },
              })
              // The write is the whole point of the window, so there is nothing left
              // to do in it: it closes, and reopening reads what was stored.
              relayOpen(null)
            } catch (error) {
              setView((current) => ({ ...current, busy: false, error: String(error?.message ?? error) }))
            }
          }

          /**
           * Approve, refuse or close the plan of this workspace.
           *
           * The answer is the plan as it is now, so the card needs no second read; the
           * Host tells the hub, which is why the window can stay open here.
           */
          async function decide(action) {
            setView((current) => ({ ...current, busy: true, error: null }))
            try {
              const plan = await relayDecide({
                workspaceId,
                action,
                planId: view.plan?.planId,
              })
              setView((current) => ({ ...current, busy: false, plan, error: null }))
            } catch (error) {
              setView((current) => ({ ...current, busy: false, error: String(error?.message ?? error) }))
            }
          }

          if (open === null) return null
          const peers = view.peers ?? []
          // One line per session: the hub choice is the radio at the start of the row, so the
          // title and the control that names it read as one item. The row that is the hub
          // says so beside its title and carries a tint, which is what makes the choice
          // visible without a second line repeating the same word under every session.
          const rows = peers.map((peer) => {
            const isHub = view.hub === peer.sessionId
            const label = peer.title ?? peer.name
            return h('li', {
              key: peer.sessionId,
              className: `maestro-peer${isHub ? ' is-hub' : ''}`,
            }, [
              h('label', { key: 'head', className: 'maestro-peer-head' }, [
                h('input', {
                  key: 'radio',
                  type: 'radio',
                  name: 'maestro-relay-hub',
                  className: 'maestro-peer-radio',
                  'aria-label': `${translate('relay.hub')}: ${label}`,
                  checked: isHub,
                  onChange: () => setView((current) => ({ ...current, hub: peer.sessionId })),
                }),
                h('span', { key: 'name', className: 'maestro-peer-name' }, [
                  h('span', { key: 'title', className: 'maestro-peer-title', title: label }, label),
                  isHub
                    ? h('span', { key: 'marker', className: 'maestro-peer-marker' }, `(${translate('relay.hub')})`)
                    : null,
                ]),
                h('span', { key: 'id', className: 'maestro-peer-id' }, shortSessionId(peer.sessionId)),
                h('span', {
                  key: 'state',
                  className: `maestro-chip${peer.live ? ' is-open' : ''}`,
                }, peer.live ? translate('relay.open') : translate('relay.closed')),
              ]),
            ])
          })

          const ledger = (view.relays ?? []).slice().reverse().map((entry) => {            const state = entry.state === 'waiting'
              ? translate('relay.waiting')
              : entry.state === 'expired'
                ? translate('relay.expired')
                : entry.state === 'refused' ? translate('relay.refused') : translate('relay.answered')
            return h('li', { key: String(entry.relayId), className: 'maestro-ledger-item' }, [
              h('div', { key: 'head', className: 'maestro-ledger-head' }, [
                h('span', {
                  key: 'from',
                  className: 'maestro-ledger-from',
                  title: `${entry.fromName ?? entry.from} → ${entry.toName ?? entry.to}`,
                }, `#${entry.relayId} · ${entry.fromName ?? entry.from} → ${entry.toName ?? entry.to}`),
                h('span', { key: 'state', className: 'maestro-chip' }, state),
              ]),
              entry.state === 'refused'
                ? h('div', { key: 'text', className: 'maestro-ledger-text' }, entry.reason === 'not-through-hub'
                  ? translate('relay.refusedWhy')
                  : String(entry.reason ?? '').startsWith('plan-step')
                    ? translate('relay.refusedPlanStep')
                    : translate('relay.refusedPlan'))
                : typeof entry.text === 'string' && entry.text !== ''
                  ? h('div', { key: 'text', className: 'maestro-ledger-text' }, entry.text.slice(0, 240))
                  : null,
            ])
          })

          const plan = view.plan
          const planSteps = plan === null || plan === undefined ? [] : (plan.steps ?? [])
          // What one step may spend: the store gives a plan two relays per step, and
          // reading it back from the plan keeps the chip honest if that ever moves.
          const relaysPerStep = planSteps.length === 0
            ? 0
            : Math.max(1, Math.floor((plan.budget ?? 0) / planSteps.length))
          // The plan is one card whatever it holds: a short line the person can decide
          // on, the request folded to three lines, and the steps as a table of contents
          // that opens one step at a time. A wall of text is a card nobody reads, and a
          // gate nobody reads is a gate nobody checks.
          const planAction = (key, label, action, primary) => h('button', {
            key,
            className: `maestro-action${primary === true ? ' is-primary' : ' is-quiet'}`,
            type: 'button',
            disabled: view.busy === true,
            onClick: () => void decide(action),
          }, translate(label))
          const brief = (text, max) => {
            const line = String(text ?? '').split('\n').map((entry) => entry.trim()).find((entry) => entry !== '')
            if (line === undefined) return ''
            return line.length > max ? `${line.slice(0, max)}…` : line
          }
          const planCard = plan === null || plan === undefined
            ? h('div', { key: 'plan', className: 'maestro-empty' }, translate('relay.planNone'))
            : h('div', { key: 'plan', className: 'maestro-plan' }, [
              h('div', { key: 'head', className: 'maestro-ledger-head' }, [
                h('span', { key: 'title', className: 'maestro-ledger-from' }, `${translate('relay.plan')} #${plan.planId}`),
                h('span', { key: 'state', className: 'maestro-chip' }, translate('relay.planState.' + plan.state)),
              ]),
              h('div', { key: 'meta', className: 'maestro-plan-meta' }, [
                h('span', { key: 'steps' }, `${translate('relay.planSteps')}: ${planSteps.length}`),
                h('span', { key: 'spent' }, `${plan.used}/${plan.budget} ${translate('relay.planBudget')}`),
                plan.decidedBy === 'chat' || plan.decidedBy === 'review'
                  ? h('span', { key: 'decided' }, translate('relay.planByChat'))
                  : null,
              ]),
              h('div', { key: 'request', className: 'maestro-request' }, [
                h('div', { key: 'label', className: 'maestro-request-label' }, translate('relay.planRequest')),
                h('div', {
                  key: 'text',
                  className: `maestro-request-text${requestOpen === true ? '' : ' is-clamped'}`,
                }, plan.request),
              ]),
              plan.request.length > 240
                ? h('button', {
                  key: 'more',
                  className: 'maestro-more',
                  type: 'button',
                  onClick: () => setRequestOpen((current) => current !== true),
                }, translate(requestOpen === true ? 'relay.planHideRequest' : 'relay.planShowRequest'))
                : null,
              planSteps.length === 0 ? null : h('div', { key: 'stepsLabel', className: 'maestro-section' }, [
                h('span', { key: 'title' }, translate('relay.planSteps')),
                h('span', { key: 'hint', className: 'maestro-section-hint' }, translate('relay.planStepsHint')),
              ]),
              planSteps.length === 0 ? null : h('div', { key: 'steps' }, planSteps.map((step) => h('details', {
                key: String(step.n),
                className: 'maestro-step',
              }, [
                h('summary', { key: 'sum', className: 'maestro-step-sum' }, [
                  h('span', { key: 'caret', className: 'maestro-step-caret', 'aria-hidden': 'true' }, '▸'),
                  h('span', { key: 'n', className: 'maestro-step-n' }, String(step.n)),
                  h('span', {
                    key: 'to',
                    className: 'maestro-step-to',
                    title: step.toName ?? step.to,
                  }, step.toName ?? step.to),
                  h('span', { key: 'brief', className: 'maestro-step-brief' }, brief(step.ask, 90)),
                  h('span', {
                    key: 'relays',
                    className: 'maestro-chip',
                    title: translate('relay.planBudget'),
                  }, `${step.relays ?? 0}/${relaysPerStep}`),
                ]),
                h('div', { key: 'body', className: 'maestro-step-body' }, step.ask),
              ]))),
              h('div', { key: 'actions', className: 'maestro-plan-actions' }, [
                plan.state === 'proposed' ? planAction('approve', 'relay.planApprove', 'approve', true) : null,
                plan.state === 'proposed' ? planAction('reject', 'relay.planReject', 'reject', false) : null,
                plan.state === 'approved' ? planAction('close', 'relay.planClose', 'close', false) : null,
              ]),
            ])

          // What the hub decided on its own, newest first. A decision still waiting to
          // be shown to the person carries a dot, and the count is the whole reason the
          // section exists: it is folded while there is nothing to review.
          const decisionList = (view.decisions ?? []).slice(-8).reverse()
          const takenAlone = (view.decisions ?? []).filter((entry) => entry.reviewedAt === null).length
          const decisionsBlock = h('details', {
            key: 'decisions',
            className: 'maestro-decisions',
            open: takenAlone > 0,
          }, [
            h('summary', { key: 'sum', className: 'maestro-decisions-sum' }, [
              h('span', { key: 'caret', className: 'maestro-step-caret', 'aria-hidden': 'true' }, '▸'),
              h('span', { key: 'title', className: 'maestro-decisions-title' }, translate('relay.decisions')),
              decisionList.length === 0
                ? null
                : h('span', { key: 'n', className: 'maestro-chip' }, String((view.decisions ?? []).length)),
            ]),
            decisionList.length === 0
              ? h('div', { key: 'none', className: 'maestro-empty' }, translate('relay.planNoDecisions'))
              : h('div', { key: 'list', className: 'maestro-decision-list' }, decisionList.map((entry) => h('div', {
                key: String(entry.id),
                className: `maestro-decision${entry.reviewedAt === null ? ' is-unseen' : ''}`,
              }, [
                h('div', { key: 'q', className: 'maestro-decision-q', title: entry.question }, entry.question),
                h('div', { key: 'a', className: 'maestro-decision-a', title: entry.chosen }, `→ ${entry.chosen}`),
              ]))),
          ])

          // Four sections, one at a time: deciding on the plan, choosing the hub,
          // reading the traffic, and the switches that govern the workspace. The panel
          // used to stack all four in one scroll, which is what made it unreadable.
          // The order is the person's: the sessions they coordinate first, then the switches
          // that govern them, then what needs deciding, then the traffic. The window opens on
          // the first, and a dot carries the attention to the plan when it needs them.
          const TABS = [
            { id: 'sessions', label: translate('relay.tab.sessions'), dot: false },
            { id: 'settings', label: translate('relay.tab.settings'), dot: false },
            { id: 'plan', label: translate('relay.plan'), dot: (plan !== null && plan !== undefined && plan.state === 'proposed') || takenAlone > 0 },
            { id: 'relays', label: translate('relay.tab.relays'), dot: false },
          ]
          const tabPanel = tab === 'sessions'
            ? h('div', { key: 'panel-sessions', className: 'maestro-relay-pane' }, [
              h('div', { key: 'hint', className: 'maestro-hint' }, translate('relay.hint')),
              peers.length === 0
                ? h('div', { key: 'empty', className: 'maestro-empty' }, translate('state.empty'))
                : h('ul', { key: 'peers', className: 'maestro-peers' }, rows),
            ])
            : tab === 'relays'
              ? h('div', { key: 'panel-relays', className: 'maestro-relay-pane' }, [
                ledger.length === 0
                  ? h('div', { key: 'empty', className: 'maestro-empty' }, translate('relay.ledgerEmpty'))
                  : h('ul', { key: 'ledger', className: 'maestro-ledger' }, ledger),
              ])
              : tab === 'settings'
                ? h('div', { key: 'panel-settings', className: 'maestro-relay-pane' }, [
                  h('label', { key: 'routing', className: 'maestro-peer-hub' }, [
                    h('input', {
                      key: 'switch',
                      type: 'checkbox',
                      checked: view.hubOnly === true,
                      onChange: (event) => setView((current) => ({ ...current, hubOnly: event.target.checked === true })),
                    }),
                    translate('relay.hubOnly'),
                  ]),
                  h('div', { key: 'routingHint', className: 'maestro-hint' }, translate('relay.hubOnlyHint')),
                  h('label', { key: 'planning', className: 'maestro-peer-hub' }, [
                    h('input', {
                      key: 'switch',
                      type: 'checkbox',
                      checked: view.planGate === true,
                      onChange: (event) => setView((current) => ({ ...current, planGate: event.target.checked === true })),
                    }),
                    translate('relay.planGate'),
                  ]),
                  h('div', { key: 'planningHint', className: 'maestro-hint' }, translate('relay.planGateHint')),
                  h('label', { key: 'initiative', className: 'maestro-field' }, [
                    h('span', { key: 'label', className: 'maestro-field-label' }, translate('relay.obedience')),
                    h('select', {
                      key: 'select',
                      className: 'maestro-select',
                      value: view.obedience,
                      onChange: (event) => setView((current) => ({ ...current, obedience: event.target.value })),
                    }, [
                      h('option', { key: 'strict', value: 'strict' }, translate('relay.obedience.strict')),
                      h('option', { key: 'balanced', value: 'balanced' }, translate('relay.obedience.balanced')),
                      h('option', { key: 'free', value: 'free' }, translate('relay.obedience.free')),
                    ]),
                  ]),
                  h('div', { key: 'initiativeHint', className: 'maestro-hint' }, translate('relay.obedienceHint')),
                  h('label', { key: 'planCard', className: 'maestro-field' }, [
                    h('span', { key: 'label', className: 'maestro-field-label' }, translate('relay.planCard')),
                    h('select', {
                      key: 'select',
                      className: 'maestro-select',
                      value: view.planCard,
                      onChange: (event) => setView((current) => ({ ...current, planCard: event.target.value })),
                    }, [
                      h('option', { key: 'chat', value: 'chat' }, translate('relay.planCard.chat')),
                      h('option', { key: 'sidebar', value: 'sidebar' }, translate('relay.planCard.sidebar')),
                    ]),
                  ]),
                  h('div', { key: 'planCardHint', className: 'maestro-hint' }, translate('relay.planCardHint')),
                  h('label', { key: 'preselect', className: 'maestro-peer-hub' }, [
                    h('input', {
                      key: 'switch',
                      type: 'checkbox',
                      checked: view.planPreselect === true,
                      onChange: (event) => setView((current) => ({ ...current, planPreselect: event.target.checked === true })),
                    }),
                    translate('relay.planPreselect'),
                  ]),
                  h('div', { key: 'preselectHint', className: 'maestro-hint' }, translate('relay.planPreselectHint')),
                  h('div', { key: 'saveHint', className: 'maestro-hint' }, translate('relay.saveHint')),
                ])
                : h('div', { key: 'panel-plan', className: 'maestro-relay-pane' }, [
                  planCard,
                  decisionsBlock,
                ])

          return h('div', { className: 'maestro-overlay' }, [
            h('style', { key: 'style' }, CSS),
            h('div', {
              key: 'scrim',
              className: 'maestro-scrim',
              onClick: () => relayOpen(null),
            }),
            h('div', {
              key: 'dialog',
              ref: dialog,
              className: 'maestro-dialog',
              role: 'dialog',
              'aria-modal': 'true',
              'aria-label': translate('relay.title'),
              tabIndex: -1,
            }, [
              h('div', { key: 'head', className: 'maestro-dialog-head' }, [
                h('div', { key: 'titles', className: 'maestro-dialog-titles' }, [
                  h('div', { key: 'title', className: 'maestro-dialog-title' }, translate('relay.title')),
                  h('div', { key: 'subtitle', className: 'maestro-dialog-sub' }, open.title === ''
                    ? translate('relay.subtitle')
                    : `${open.title} — ${translate('relay.subtitle')}`),
                ]),
                h('button', {
                  key: 'close',
                  className: 'maestro-close',
                  type: 'button',
                  onClick: () => relayOpen(null),
                }, translate('action.close')),
              ]),
              h('div', { key: 'alerts', className: 'maestro-dialog-alerts' }, [
                view.status === 'loading'
                  ? h('div', { key: 'loading', className: 'maestro-empty' }, translate('state.loading'))
                  : null,
                view.status === 'error'
                  ? h('div', { key: 'failed', className: 'maestro-error' }, view.error)
                  : null,
                view.problem === null || view.problem === undefined
                  ? null
                  : h('div', { key: 'store', className: 'maestro-error' }, `${translate('state.storeProblem')} ${view.problem}`),
              ]),
              h('div', {
                key: 'tabs',
                className: 'maestro-tabs',
                role: 'group',
                'aria-label': translate('relay.tabs'),
              }, TABS.map((entry) => h('button', {
                key: entry.id,
                type: 'button',
                className: `maestro-tab${tab === entry.id ? ' is-active' : ''}`,
                'aria-pressed': tab === entry.id,
                onClick: () => setTab(entry.id),
              }, [
                h('span', { key: 'label' }, entry.label),
                entry.dot === true
                  ? h('span', { key: 'dot', className: 'maestro-dot', 'aria-hidden': 'true' })
                  : null,
              ]))),
              h('div', { key: 'body', className: 'maestro-dialog-body' }, tabPanel),
              h('div', { key: 'foot', className: 'maestro-dialog-foot' }, [
                h('button', {
                  key: 'save',
                  className: 'maestro-action is-primary',
                  type: 'button',
                  disabled: view.busy === true || (view.problem !== null && view.problem !== undefined),
                  onClick: () => void save(),
                }, translate('relay.save')),
                h('button', {
                  key: 'closeFoot',
                  className: 'maestro-action is-quiet',
                  type: 'button',
                  onClick: () => relayOpen(null),
                }, translate('action.close')),
              ]),
            ]),
          ])
        }

        // The menu renders the glyph its action names, so the key needs a row.
        ctx.slots.inject('contextMenu.icon', () => ctx.slots.register({
          name: 'contextMenu.icon',
          key: MENU_ICON,
        }, RelayGlyph))

        // The panel opens from the workspace row, which is not a session, so it
        // asks the Host by workspace id. The waiting form is load-bearing: on a cold
        // start this half applies before the menu plugin publishes its service, and
        // reading that service once dropped the row for the whole run.
        ctx.inject(['contextMenus'], (scoped) => {
          const menus = scoped.get('contextMenus')
          if (menus === undefined || typeof menus.register !== 'function') return
          const dispose = menus.register({
            id: 'maestro.relay.open',
            target: 'workspace',
            order: 120,
            resolve: (target) => [{
              id: 'maestro.relay.open',
              label: translate('relay.menu'),
              icon: { key: MENU_ICON },
              run: () => relayOpen({
                workspaceId: target === undefined || target === null ? null : target.workspaceId,
                title: target === undefined || target === null ? '' : String(target.displayTitle ?? ''),
                nonce: Date.now(),
              }),
            }],
          })
          if (typeof dispose === 'function') scoped.effect(() => dispose, 'maestro: relay menu entry')
        })

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'maestro-relay-panel',
          order: 31,
        }, RelayPanel))

        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: 'maestro-directories-control',
          order: 40,
          label: () => translate('control.title'),
        }, Control))

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'maestro-directories-panel',
          order: 30,
        }, Panel))
      },
    }
  },
})
