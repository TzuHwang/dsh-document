/**
 * The editor page: the isolated iframe's main thread. It starts LibreOffice
 * (ZetaOffice, through zetajs's helper) on the page's canvas, installs a CJK
 * font first, and relays requests from the engine (DSH's page, the parent) to
 * the office thread and its answers back.
 *
 * Files reach LibreOffice through Emscripten's in-memory file system (`FS`).
 */
import {
  CHANNEL,
  EXPORT_FILTERS,
  isEnvelope,
  type EditorConfig,
  type Envelope,
  type FromEditor,
  type Request,
  type ThreadMessage,
  type ThreadRequest,
  type WithoutId,
} from '../protocol.ts'
import { bridgeInput } from './ime.ts'

/** The part of zetajs's `ZetaHelperMain` used here. */
interface ZetaHelperMain {
  readonly Module: { preRun?: (() => void)[] }
  thrPort: MessagePort
  start(onStarted: () => void): void
}
type ZetaHelperMainClass = new (threadJs: string, options: { threadJsType: 'classic'; wasmPkg: string }) => ZetaHelperMain

/** Emscripten's file system, a global once `soffice.js` ran. Never `Module.FS`: that aborts. */
interface EmscriptenFs {
  mkdirTree(path: string): void
  writeFile(path: string, data: Uint8Array): void
  readFile(path: string): Uint8Array
  unlink(path: string): void
}
const fs = (): EmscriptenFs => (globalThis as unknown as { FS: EmscriptenFs }).FS

const FONT_DIR = '/instdir/share/fonts/truetype'

const config = (window as unknown as { __DSH_DOCUMENT__: EditorConfig }).__DSH_DOCUMENT__

function send(message: FromEditor, transfer: Transferable[] = []): void {
  const envelope: Envelope<FromEditor> = { ...message, channel: CHANNEL }
  window.parent.postMessage(envelope, location.origin, transfer)
}

/** A file extension safe to use in an in-memory path. */
const safeExtension = (extension: string): string => /^[a-z0-9]{1,8}$/.test(extension) ? extension : 'bin'

/** Requests waiting for the office thread, by thread id. */
const pending = new Map<number, (message: ThreadMessage) => void>()
let nextId = 0
let thread: MessagePort | undefined

function toThread(request: WithoutId<ThreadRequest>): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const id = ++nextId
    pending.set(id, message => {
      if ('ok' in message && message.ok) resolve(message.value)
      else reject(new Error('error' in message ? message.error : 'unknown error'))
    })
    thread!.postMessage({ ...request, id })
  })
}

function onThread(event: MessageEvent<ThreadMessage>): void {
  const message = event.data
  if ('event' in message) {
    send(message.event === 'selection' ? { type: 'selection', selection: message.selection } : { type: message.event })
    return
  }
  const settle = pending.get(message.id)
  pending.delete(message.id)
  settle?.(message)
}

async function handle(request: Request): Promise<unknown> {
  if (request.type === 'open') {
    let url: string | undefined
    if (request.bytes !== undefined) {
      // LibreOffice detects the format by content; the extension keeps its filter choice unsurprising.
      const path = `/tmp/document.${safeExtension(request.extension)}`
      fs().writeFile(path, new Uint8Array(request.bytes))
      url = `file://${path}`
    }
    await toThread({ cmd: 'open', url })
    // Have Qt fit the new document window to the canvas and repaint now.
    window.dispatchEvent(new Event('resize'))
    return undefined
  }
  if (request.type === 'save') {
    const filter = EXPORT_FILTERS[request.extension]
    if (filter === undefined) throw new Error(`cannot save .${request.extension} files`)
    const path = `/tmp/export.${safeExtension(request.extension)}`
    await toThread({ cmd: 'export', url: `file://${path}`, filter })
    const bytes = fs().readFile(path)
    fs().unlink(path)
    // A copy into a plain ArrayBuffer: the file system's memory may be shared.
    return bytes.slice().buffer
  }
  if (request.type === 'isModified') return toThread({ cmd: 'isModified' })
  if (request.type === 'getSelection') return toThread({ cmd: 'getSelection' })
  if (request.type === 'read') return toThread({ cmd: 'read', from: request.from, to: request.to })
  if (request.type === 'edit') return toThread({ cmd: 'edit', operations: request.operations })
  return toThread({ cmd: 'getText' })
}

window.addEventListener('message', (event) => {
  if (event.source !== window.parent || !isEnvelope(event.data)) return
  const request = event.data as unknown as Envelope<Request>
  if (thread === undefined) {
    send({ type: 'reply', id: request.id, ok: false, error: 'LibreOffice has not started yet' })
    return
  }
  handle(request).then(
    value => send({ type: 'reply', id: request.id, ok: true, value }, value instanceof ArrayBuffer ? [value] : []),
    (error: unknown) => send({ type: 'reply', id: request.id, ok: false, error: error instanceof Error ? error.message : String(error) }),
  )
})

/** The CJK font, or undefined when it cannot be fetched (documents then show boxes for CJK text). */
async function fetchFont(): Promise<Uint8Array | undefined> {
  if (config.cjkFontUrl === '') return undefined
  try {
    const response = await fetch(config.cjkFontUrl)
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return new Uint8Array(await response.arrayBuffer())
  } catch (error) {
    console.warn('dsh-document: no CJK font', error)
    return undefined
  }
}

async function start(): Promise<void> {
  const [{ ZetaHelperMain }, font] = await Promise.all([
    import(/* @vite-ignore */ `${config.zetajsUrl}zetaHelper.js`) as Promise<{ ZetaHelperMain: ZetaHelperMainClass }>,
    fetchFont(),
  ])
  // `thread.js` resolves against this page: the host serves it next to it.
  const helper = new ZetaHelperMain('thread.js', { threadJsType: 'classic', wasmPkg: `url:${config.zetaofficeUrl}` })
  if (font !== undefined) {
    // Before LibreOffice starts, so its font scan sees it.
    helper.Module.preRun = [() => {
      fs().mkdirTree(FONT_DIR)
      fs().writeFile(`${FONT_DIR}/dsh-document-cjk.otf`, font)
    }]
  }
  helper.start(() => {
    thread = helper.thrPort
    thread.onmessage = onThread
    bridgeInput(document.getElementById('qtcanvas') as HTMLCanvasElement)
  })
}

// Focus leaving this page (for the chat composer, another tab) is when the engine saves.
window.addEventListener('blur', () => send({ type: 'blur' }))

start().catch((error: unknown) => {
  send({ type: 'failed', message: error instanceof Error ? error.message : String(error) })
})
