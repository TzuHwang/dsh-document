import { describe, expect, it } from 'vitest'
import { Documents } from '../src/bridge.ts'
import type { OpenDocument } from '../src/engine.ts'

const workspaces: Record<string, string> = { a: 'C:/ws', b: 'C:/ws', other: 'D:/elsewhere' }

function mounted(sessionId: string, path: string): OpenDocument {
  return { sessionId, path, ready: Promise.resolve(), read: async () => ({}) as never, edit: async () => ({}) as never }
}

describe('Documents', () => {
  it('finds a document another session of the same workspace opened', () => {
    const documents = new Documents(sessionId => workspaces[sessionId])
    const report = mounted('a', 'report.docx')
    documents.register(report)
    expect(documents.get('a', 'report.docx')).toBe(report)
    // A new conversation in the workspace: the document stays in the center and stays reachable.
    expect(documents.get('b', 'report.docx')).toBe(report)
    expect(documents.get('other', 'report.docx')).toBeUndefined()
    expect(documents.get('unknown', 'report.docx')).toBeUndefined()
  })

  it('prefers the session\'s own mount and forgets withdrawn ones', () => {
    const documents = new Documents(sessionId => workspaces[sessionId])
    const fromA = mounted('a', 'report.docx')
    const fromB = mounted('b', 'report.docx')
    const withdrawA = documents.register(fromA)
    documents.register(fromB)
    expect(documents.get('a', 'report.docx')).toBe(fromA)
    withdrawA()
    expect(documents.get('a', 'report.docx')).toBe(fromB)
  })

  it('wakes a waiting call when a same-workspace document mounts', async () => {
    const documents = new Documents(sessionId => workspaces[sessionId])
    const waiting = documents.waitFor('b', 'report.docx', 1_000)
    const report = mounted('a', 'report.docx')
    documents.register(report)
    await expect(waiting).resolves.toBe(report)
  })
})
