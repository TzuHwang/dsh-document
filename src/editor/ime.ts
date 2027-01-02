/**
 * Input methods (IME) for LibreOffice's canvas. ZetaOffice's Qt5 WebAssembly port takes
 * only raw key events on its canvas, and the browser turns input methods off while a canvas
 * has the focus: no IME could be switched on (Shift, Ctrl+Space) or compose there.
 *
 * A textarea over the canvas keeps the focus instead, so the IME works on it. Keys that are
 * not the IME's go on to the canvas as copies; composed text reaches Qt as one key press per
 * character, which Qt types like any other (also in LibreOffice's dialogs, one undo step as typing).
 */

/** Where the textarea shows while composing: below the last click, which is near the cursor. */
let anchor = { x: 16, y: 16 }

/** A copy of `event` for the canvas. Untrusted events keep `keyCode` and `which` only as own properties. */
function copyKey(event: KeyboardEvent): KeyboardEvent {
  const copy = new KeyboardEvent(event.type, {
    key: event.key,
    code: event.code,
    location: event.location,
    repeat: event.repeat,
    ctrlKey: event.ctrlKey,
    shiftKey: event.shiftKey,
    altKey: event.altKey,
    metaKey: event.metaKey,
    bubbles: true,
    cancelable: true,
  })
  for (const name of ['keyCode', 'which', 'charCode'] as const) Object.defineProperty(copy, name, { value: event[name] })
  return copy
}

/** Type `text` into Qt: a key press per character, as Qt takes a key's text from `key`. */
function typeText(canvas: HTMLCanvasElement, text: string): void {
  for (const character of text) {
    if (character === '\r' || character === '\n') continue
    for (const type of ['keydown', 'keyup']) {
      canvas.dispatchEvent(new KeyboardEvent(type, { key: character, bubbles: true, cancelable: true }))
    }
  }
}

/** A key the IME handles: it composes, or the browser marks it as the IME's ("Process", 229). */
const forIme = (event: KeyboardEvent): boolean => event.isComposing || event.key === 'Process' || event.keyCode === 229

export function bridgeInput(canvas: HTMLCanvasElement): void {
  const input = document.createElement('textarea')
  input.setAttribute('autocomplete', 'off')
  input.setAttribute('autocorrect', 'off')
  input.setAttribute('autocapitalize', 'off')
  input.spellcheck = false
  input.dataset['dshDocumentIme'] = ''
  // Clicks pass through to the canvas; it shows only while composing (see `show`).
  Object.assign(input.style, {
    position: 'fixed', left: '0', top: '0', width: '1px', height: '1px', padding: '0', margin: '0',
    border: '0', outline: 'none', resize: 'none', overflow: 'hidden', whiteSpace: 'pre',
    opacity: '0', pointerEvents: 'none', zIndex: '1', font: '16px sans-serif', lineHeight: '24px',
  } satisfies Partial<CSSStyleDeclaration>)
  document.body.append(input)

  const focus = (): void => {
    if (document.activeElement !== input) input.focus({ preventScroll: true })
  }
  /** While composing, the textarea shows its text near the cursor, and the IME's candidates beside it. */
  const show = (composing: boolean): void => {
    if (!composing) {
      Object.assign(input.style, { opacity: '0', width: '1px', height: '1px', left: '0', top: '0', boxShadow: 'none' })
      return
    }
    const width = Math.min(320, window.innerWidth - 8)
    Object.assign(input.style, {
      opacity: '1', width: `${width}px`, height: '24px', background: '#fff', color: '#000',
      padding: '0 4px', boxShadow: '0 1px 4px rgba(0, 0, 0, 0.35)',
      left: `${Math.max(4, Math.min(anchor.x, window.innerWidth - width - 4))}px`,
      top: `${Math.max(4, Math.min(anchor.y + 20, window.innerHeight - 28))}px`,
    })
  }

  /** Codes of keys passed on to the canvas and not released yet: only their key-ups follow them. */
  const forwarded = new Set<string>()
  input.addEventListener('keydown', (event) => {
    if (forIme(event)) return
    // As on the canvas before: the browser's own action (a character in the textarea, Tab
    // moving the focus, Ctrl+S saving the page) does not happen; LibreOffice handles the key.
    event.preventDefault()
    forwarded.add(event.code)
    canvas.dispatchEvent(copyKey(event))
  })
  input.addEventListener('keyup', (event) => {
    if (!forwarded.delete(event.code)) return
    event.preventDefault()
    canvas.dispatchEvent(copyKey(event))
  })

  input.addEventListener('compositionstart', () => show(true))
  input.addEventListener('compositionend', (event) => {
    show(false)
    input.value = ''
    typeText(canvas, event.data)
  })
  input.addEventListener('input', (event) => {
    const { inputType, data, isComposing } = event as InputEvent
    if (isComposing) return
    // Text an IME commits without composing (full-width punctuation); a paste or drop is LibreOffice's.
    if (inputType === 'insertText' && data !== null) typeText(canvas, data)
    input.value = ''
  })

  // A click goes to Qt (its listeners are on the canvas); the focus stays on the textarea.
  canvas.addEventListener('mousedown', (event) => {
    anchor = { x: event.clientX, y: event.clientY }
    event.preventDefault()
    focus()
  })
  canvas.addEventListener('focus', focus)
  window.addEventListener('focus', focus)
  focus()
}
