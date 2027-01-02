import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentChannel } from '../src/agent-channel.ts'
import { locateDocument, save } from '../src/host.ts'
import { LOCATE_ROUTE, WRITE_ROUTE, writeQuery } from '../src/protocol.ts'
import { registerTools, type ToolsHost } from '../src/tools.ts'
import { OpenedFiles, type FsTarget } from '../src/workspace.ts'

// The project and a worktree both hold report.docx. Session `moved` started in
// the project and works in the worktree; `moving` is moved by a test.
let temp: string
let project: string
let worktree: string
let server: Server
let directories: Record<string, string>

const asTarget = (path: string) => path as unknown as FsTarget
const asPath = (target: FsTarget) => target as unknown as string
const version = (path: string) => String(statSync(path, { bigint: true }).mtimeNs)

const host = {
  fs: {
    resolve: async (path: string, options?: { cwd?: string }) => asTarget(resolve(options?.cwd ?? '/', path)),
    contains: (parent: FsTarget, child: FsTarget) => {
      const inside = relative(asPath(parent), asPath(child))
      return !inside.startsWith('..') && !isAbsolute(inside)
    },
    stat: async (target: FsTarget) => {
      const info = statSync(asPath(target), { throwIfNoEntry: false })
      return info === undefined ? undefined : { version: version(asPath(target)), type: info.isFile() ? 'file' as const : 'directory' as const }
    },
    processPath: asPath,
  },
  workspaceFiles: {
    scopeOf: async (sessionId: string) => directories[sessionId] === undefined ? undefined : { workspaceRoot: directories[sessionId] },
  },
}

beforeEach(async () => {
  temp = mkdtempSync(join(tmpdir(), 'dsh-document-workspace-'))
  project = join(temp, 'project')
  worktree = join(temp, 'worktree')
  for (const dir of [project, worktree]) {
    mkdirSync(dir)
    writeFileSync(join(dir, 'report.docx'), `in ${dir}`)
  }
  directories = { moved: worktree, stays: project, moving: project }
  const opened = new OpenedFiles(host)
  server = createServer((req, res) => { void (req.url!.startsWith(LOCATE_ROUTE) ? locateDocument(opened, req, res) : save(host, opened, req, res)) })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
})
afterEach(async () => {
  await new Promise(done => server.close(done))
  rmSync(temp, { recursive: true, force: true })
})

const origin = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`
const locate = async (sessionId: string, path: string) => {
  const response = await fetch(`${origin()}${LOCATE_ROUTE}?${writeQuery({ sessionId, path })}`)
  return [response.status, await response.json()]
}
const post = (sessionId: string, path: string, expected?: string) =>
  fetch(`${origin()}${WRITE_ROUTE}?${writeQuery({ sessionId, path, version: expected })}`, { method: 'POST', body: 'edited' })
const contents = () => [project, worktree].map(dir => readFileSync(join(dir, 'report.docx'), 'utf8'))

describe('saving', () => {
  it('writes where the session works now, not to its original project', async () => {
    const response = await post('moved', 'report.docx', version(join(worktree, 'report.docx')))
    expect(response.status).toBe(200)
    expect(contents()).toEqual([`in ${project}`, 'edited'])
  })

  it('writes to the project for a session that did not move', async () => {
    expect((await post('stays', 'report.docx', version(join(project, 'report.docx')))).status).toBe(200)
    expect(contents()).toEqual(['edited', `in ${worktree}`])
  })

  it('refuses paths outside the directory, unknown sessions and stale versions, writing nothing', async () => {
    const outside = await post('moved', join(project, 'report.docx'))
    expect([outside.status, await outside.json()]).toEqual([403, { error: 'outside-workspace' }])
    const unknown = await post('unknown', 'report.docx')
    expect([unknown.status, await unknown.json()]).toEqual([404, { error: 'session-not-found' }])
    expect((await post('moved', 'report.docx', 'old')).status).toBe(409)
    expect(contents()).toEqual([`in ${project}`, `in ${worktree}`])
  })
})

describe('a document open while its session moves', () => {
  it('still saves to the file it was opened from', async () => {
    const file = join(project, 'report.docx')
    expect(await locate('moving', 'report.docx')).toEqual([200, { file }])
    directories.moving = worktree
    expect((await post('moving', file, version(file))).status).toBe(200)
    expect(contents()).toEqual(['edited', `in ${worktree}`])
    // Opened again, the path is the new directory's file.
    expect(await locate('moving', 'report.docx')).toEqual([200, { file: join(worktree, 'report.docx') }])
  })

  it('opens the way to that file only, for that session only', async () => {
    writeFileSync(join(project, 'other.docx'), 'other')
    await locate('moving', 'report.docx')
    directories.moving = worktree
    expect((await post('moving', join(project, 'other.docx'))).status).toBe(403)
    expect((await post('moved', join(project, 'report.docx'))).status).toBe(403)
  })

  it('does not make a file outside the workspace writable by locating it', async () => {
    const file = join(project, 'report.docx')
    expect(await locate('moved', file)).toEqual([200, { file }])
    expect((await post('moved', file)).status).toBe(403)
    expect(contents()).toEqual([`in ${project}`, `in ${worktree}`])
    expect(await locate('unknown', 'report.docx')).toEqual([404, { error: 'session-not-found' }])
  })
})

describe('document_read', () => {
  const setup = () => {
    const tools = new Map<string, { execute(args: object, exec: object): Promise<unknown> }>()
    const call = vi.fn(async () => ({ total: 0, pending: 0, blocks: [] }))
    registerTools({
      ...host,
      effect: (factory: () => () => void) => factory(),
      tools: { register: (tool: { name: string; execute(args: object, exec: object): Promise<unknown> }) => { tools.set(tool.name, tool); return () => {} } },
    } as unknown as ToolsHost, { call } as unknown as AgentChannel, () => false)
    const read = (path: string) => tools.get('document_read')!.execute({ path }, {
      signal: new AbortController().signal,
      // The header keeps the original project.
      agent: { session: { id: 'moved', header: { cwd: project } } },
    })
    return { call, read }
  }

  it('takes an absolute path in the directory the session works in', async () => {
    const { call, read } = setup()
    await read(join(worktree, 'report.docx'))
    expect(call).toHaveBeenCalledWith({ sessionId: 'moved', path: 'report.docx', file: join(worktree, 'report.docx') }, expect.objectContaining({ kind: 'read' }), expect.any(Number), expect.anything())
  })

  it('refuses the original project\'s files', async () => {
    const { call, read } = setup()
    await expect(read(join(project, 'report.docx'))).rejects.toThrow('outside the session\'s workspace')
    expect(call).not.toHaveBeenCalled()
  })
})
