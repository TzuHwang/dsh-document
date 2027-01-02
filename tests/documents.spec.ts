import { afterEach, describe, expect, it, vi } from 'vitest'
import { Documents, documentFor, startBridge, type BridgeDeps } from '../src/bridge.ts'
import type { OpenDocument } from '../src/engine.ts'

function mounted(sessionId: string, file: string, path = 'report.docx'): OpenDocument {
  return { sessionId, path, file, ready: Promise.resolve(), read: async () => ({}) as never, edit: async () => ({}) as never }
}

// Conversations of one project, C:/ws; `b` may work in a worktree.
function setup(scope: 'workspace' | 'session' = 'workspace') {
  const documents = new Documents()
  const openTab = vi.fn()
  const deps = {
    editor: { scopeKey: (sessionId: string, root?: string) => scope === 'session' ? sessionId : root ?? null, viewState: { openTab } },
    sessions: { getSnapshot: () => ({ byId: { a: { cwd: 'C:/ws' }, b: { cwd: 'C:/ws' } } }), subscribe: () => () => {} },
  } as unknown as BridgeDeps
  const call = (kind: 'read' | 'edit', sessionId: string, file: string) => documentFor(documents, deps, {
    id: '1', sessionId, path: 'report.docx', file, operation: kind === 'read' ? { kind } : { kind, operations: [], track: false },
  })
  return { documents, openTab, call }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('documentFor', () => {
  it('finds a document another session opened: a new conversation keeps it in the center', async () => {
    const { documents, openTab, call } = setup()
    const report = mounted('a', 'C:/ws/report.docx')
    const withdraw = documents.register(report)
    await expect(call('read', 'b', report.file)).resolves.toBe(report)
    expect(openTab).not.toHaveBeenCalled()
    withdraw()
    expect(documents.get(report.file)).toBeUndefined()
  })

  it('brings the tab of an edited document forward, whatever path it was opened by', async () => {
    const { documents, openTab, call } = setup()
    const report = mounted('a', 'D:/worktree/report.docx', 'D:/worktree/report.docx')
    documents.register(report)
    await expect(call('edit', 'b', report.file)).resolves.toBe(report)
    expect(openTab).toHaveBeenCalledWith('C:/ws', report.path)
  })

  it('opens a document that is not open and waits for it', async () => {
    const { documents, openTab, call } = setup()
    const result = call('read', 'b', 'D:/worktree/report.docx')
    // The key the layout shows: the original project.
    expect(openTab).toHaveBeenCalledWith('C:/ws', 'report.docx')
    documents.register(mounted('b', 'D:/worktree/other.docx', 'other.docx'))
    const report = mounted('b', 'D:/worktree/report.docx')
    documents.register(report)
    await expect(result).resolves.toBe(report)
  })

  it.each(['a', 'b'])('refuses while session %s has the path open from another directory', async (opener) => {
    // `b` itself when it opened the document before it moved.
    const { documents, openTab, call } = setup()
    documents.register(mounted(opener, 'C:/ws/report.docx'))
    for (const kind of ['read', 'edit'] as const) await expect(call(kind, 'b', 'D:/worktree/report.docx')).rejects.toThrow('of another directory')
    expect(openTab).not.toHaveBeenCalled()
  })

  it('refuses at once when the opened tab turns out to hold another file', async () => {
    const { documents, call } = setup()
    const result = call('read', 'b', 'D:/worktree/report.docx')
    documents.register(mounted('a', 'C:/ws/report.docx'))
    await expect(result).rejects.toThrow('of another directory')
  })

  it('opens the document beside one of another session with tabs of its own', async () => {
    const { documents, call } = setup('session')
    documents.register(mounted('a', 'C:/ws/report.docx'))
    const result = call('edit', 'b', 'D:/worktree/report.docx')
    const own = mounted('b', 'D:/worktree/report.docx')
    documents.register(own)
    await expect(result).resolves.toBe(own)
  })

  it('gives up when the document does not open', async () => {
    vi.useFakeTimers()
    const result = setup().call('read', 'b', 'D:/worktree/report.docx')
    vi.advanceTimersByTime(150_001)
    await expect(result).rejects.toThrow('did not open in the editor in time')
  })
})

describe('the agent stream', () => {
  class FakeEventSource {
    static readonly CLOSED = 2
    static readonly all: FakeEventSource[] = []
    readyState = 0
    onerror: (() => void) | undefined
    readonly listeners = new Map<string, (event: object) => void>()
    constructor() { FakeEventSource.all.push(this) }
    addEventListener(type: string, listener: (event: object) => void) { this.listeners.set(type, listener) }
    close() { this.readyState = 2 }
    refuse() { this.readyState = 2; this.onerror!() }
  }

  it('reopens after the host refused it, until the plugin stops', () => {
    vi.useFakeTimers()
    vi.stubGlobal('EventSource', FakeEventSource)
    const all = FakeEventSource.all
    const stop = startBridge(new Documents(), {} as BridgeDeps)
    expect(all).toHaveLength(1)
    // A dropped connection: the browser reconnects by itself.
    all[0]!.onerror!()
    vi.advanceTimersByTime(120_000)
    expect(all).toHaveLength(1)
    // Refused (signed out): retried, ever less often.
    all[0]!.refuse()
    vi.advanceTimersByTime(5_000)
    expect(all).toHaveLength(2)
    all[1]!.refuse()
    vi.advanceTimersByTime(9_999)
    expect(all).toHaveLength(2)
    vi.advanceTimersByTime(1)
    expect(all).toHaveLength(3)
    // Signed in again: the next refusal starts over.
    all[2]!.listeners.get('page')!({ data: 'id' })
    all[2]!.refuse()
    vi.advanceTimersByTime(5_000)
    expect(all).toHaveLength(4)
    all[3]!.refuse()
    stop()
    vi.advanceTimersByTime(120_000)
    expect(all).toHaveLength(4)
  })
})
