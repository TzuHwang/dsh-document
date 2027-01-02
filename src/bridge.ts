/**
 * The page side of the AI's document tools: listens on the host's agent
 * stream, and runs each call on the document mounted in this page. A call for
 * a document that is not open opens it in the center (as the user would from
 * the file tree) and waits for LibreOffice. A page that does not show the
 * call's session answers `unavailable`, so another page may serve it.
 */
import type { EditorService } from '@dsh-editor/core'
import type { DocumentRegistry, OpenDocument } from './engine.ts'
import { AGENT_REPLY_ROUTE, AGENT_ROUTE, type AgentReply, type AgentRequest } from './protocol.ts'

/** Opening a document may start LibreOffice first (a download the first time). */
const OPEN_TIMEOUT_MS = 150_000
/** Pauses before reopening a refused agent stream: doubling, up to the last. */
const RECONNECT_MS = [5_000, 60_000] as const

interface Observable<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

export interface BridgeDeps {
  readonly editor: EditorService
  /** DSH's selected session (`ctx.uiSession.adapter.current`). */
  readonly current: Observable<{ readonly key: string | undefined }>
  /** DSH's session list (`ctx.sessions.list`); `cwd` stays the original project when a session moves. */
  readonly sessions: Observable<{ readonly byId: Readonly<Record<string, { readonly cwd?: string } | undefined>> }>
}

/**
 * The documents mounted in this page. The center keeps a document while the
 * conversation changes within its workspace, so a session also reaches one
 * another session opened. They are told apart by file, not by path: sessions
 * of one project may work in different directories.
 */
export class Documents {
  private readonly open = new Set<OpenDocument>()
  private readonly listeners = new Set<() => void>()

  readonly register: DocumentRegistry = (document) => {
    this.open.add(document)
    for (const listener of [...this.listeners]) listener()
    return () => { this.open.delete(document) }
  }

  get(file: string): OpenDocument | undefined {
    return this.find(document => document.file === file)
  }

  find(matches: (document: OpenDocument) => boolean): OpenDocument | undefined {
    return [...this.open].find(matches)
  }

  /** The first value `probe` returns as documents mount; rejects when it throws, or with `timeout` after `timeoutMs`. */
  until<T>(probe: () => T | undefined, timeoutMs: number, timeout: string): Promise<T> {
    return new Promise((resolve, reject) => {
      const settle = (finish: () => void): void => {
        clearTimeout(timer)
        this.listeners.delete(check)
        finish()
      }
      const check = (): void => {
        try {
          const value = probe()
          if (value !== undefined) settle(() => resolve(value))
        } catch (error) {
          settle(() => reject(error))
        }
      }
      const timer = setTimeout(() => settle(() => reject(new Error(timeout))), timeoutMs)
      this.listeners.add(check)
      check()
    })
  }
}

/** The document for `request`, opened in the center when it is not. */
export async function documentFor(documents: Documents, { editor, sessions }: Pick<BridgeDeps, 'editor' | 'sessions'>, request: AgentRequest): Promise<OpenDocument> {
  const { path, file } = request
  // The layout keys its tabs by the original project (`cwd`); another key would open a tab it does not show.
  const scopeKeyOf = (sessionId: string): string | null => editor.scopeKey(sessionId, sessions.getSnapshot().byId[sessionId]?.cwd)
  const scopeKey = scopeKeyOf(request.sessionId)
  /** The mounted document. Throws when its tab holds another file: one of before the session moved, or of a session elsewhere. */
  const probe = (): OpenDocument | undefined => {
    const document = documents.get(file)
    if (document === undefined && documents.find(other => other.path === path && scopeKeyOf(other.sessionId) === scopeKey) !== undefined) {
      throw new Error(`the editor has ${path} of another directory open in its place; ask the user to close that tab first`)
    }
    return document
  }
  const mounted = probe()
  // An edit shows: bring its tab forward (a kept tab may be hidden).
  if (scopeKey !== null && (mounted === undefined || request.operation.kind === 'edit')) editor.viewState.openTab(scopeKey, mounted?.path ?? path)
  const document = mounted ?? await documents.until(probe, OPEN_TIMEOUT_MS, `${path} did not open in the editor in time`)
  await document.ready
  return document
}

export function startBridge(documents: Documents, deps: BridgeDeps): () => void {
  const { editor } = deps
  let page: string | undefined
  let events: EventSource
  let reconnect: ReturnType<typeof setTimeout> | undefined
  let pause: number = RECONNECT_MS[0]

  const reply = (body: AgentReply): void => {
    void fetch(AGENT_REPLY_ROUTE.slice(1), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }).catch(() => {
      // The host is gone; its call times out.
    })
  }

  const handle = async (request: AgentRequest, from: string): Promise<void> => {
    const shown = editor.settings.getSnapshot()?.enabled === true && deps.current.getSnapshot().key === request.sessionId
    if (!shown) {
      reply({ id: request.id, page: from, ok: false, unavailable: true, error: 'this page does not show the session' })
      return
    }
    try {
      const document = await documentFor(documents, deps, request)
      const { operation } = request
      const value = operation.kind === 'read' ? await document.read(operation.from, operation.to) : await document.edit(operation.operations, operation.track)
      reply({ id: request.id, page: from, ok: true, value })
    } catch (error) {
      reply({ id: request.id, page: from, ok: false, error: error instanceof Error ? error.message : String(error) })
    }
  }

  const connect = (): void => {
    events = new EventSource(AGENT_ROUTE.slice(1))
    events.addEventListener('page', (event) => {
      page = (event as MessageEvent<string>).data
      pause = RECONNECT_MS[0]
    })
    events.onmessage = (event: MessageEvent<string>) => {
      if (page === undefined) return
      let request: AgentRequest
      try {
        request = JSON.parse(event.data) as AgentRequest
      } catch {
        return
      }
      void handle(request, page)
    }
    // The browser reconnects a dropped stream, but gives up on a refused one (the login
    // ended): the user may sign in again from another tab.
    events.onerror = () => {
      if (events.readyState !== EventSource.CLOSED) return
      reconnect = setTimeout(connect, pause)
      pause = Math.min(pause * 2, RECONNECT_MS[1])
    }
  }
  connect()
  return () => {
    clearTimeout(reconnect)
    events.close()
  }
}
