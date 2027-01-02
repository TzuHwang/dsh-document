/**
 * A session's files on the host. DSH 0.3 can move a session to another
 * directory (a worktree) at any time; its header keeps the original one. So a
 * document is known by its file, the absolute path the host resolved when it
 * was opened: a relative path may name another file later.
 */
export interface FsTarget { readonly __target: unique symbol }

export interface WorkspaceHost {
  fs: {
    resolve(path: string, options?: { cwd?: string }): Promise<FsTarget>
    contains(parent: FsTarget, child: FsTarget): boolean
    /** The absolute path, links resolved: one spelling per file. */
    processPath(target: FsTarget): string
  }
  /** Where the session works now, as DSH's own reads resolve it. */
  workspaceFiles: { scopeOf(sessionId: string): Promise<{ readonly workspaceRoot: string } | undefined> }
}

export class SessionNotFoundError extends Error {
  override readonly name = 'SessionNotFoundError'
}

export class OutsideWorkspaceError extends Error {
  override readonly name = 'OutsideWorkspaceError'
}

export interface Located {
  readonly root: FsTarget
  readonly target: FsTarget
  readonly file: string
  /** Whether the file is in the directory the session works in now. */
  readonly inside: boolean
}

/** `path`: absolute, or relative to the directory the session works in now. */
export async function locate(host: WorkspaceHost, sessionId: string, path: string): Promise<Located> {
  const scope = await host.workspaceFiles.scopeOf(sessionId)
  if (scope === undefined) throw new SessionNotFoundError('the session does not exist')
  const root = await host.fs.resolve(scope.workspaceRoot)
  const target = await host.fs.resolve(path, { cwd: scope.workspaceRoot })
  return { root, target, file: host.fs.processPath(target), inside: host.fs.contains(root, target) }
}

/**
 * The documents sessions opened from their workspace. They stay writable when
 * the session moves away, so an open editor can still save to its file;
 * everything else is confined to the directory the session works in now.
 */
export class OpenedFiles {
  private readonly files = new Set<string>()

  constructor(private readonly host: WorkspaceHost) {}

  /** The file a document is opened from. */
  async open(sessionId: string, path: string): Promise<string> {
    const { file, inside } = await locate(this.host, sessionId, path)
    if (inside) this.files.add(`${sessionId}\0${file}`)
    return file
  }

  /** The target of a save; rejects with {@link OutsideWorkspaceError} when the session may not write it. */
  async writable(sessionId: string, path: string): Promise<FsTarget> {
    const { target, file, inside } = await locate(this.host, sessionId, path)
    if (!inside && !this.files.has(`${sessionId}\0${file}`)) throw new OutsideWorkspaceError(`${path} is outside the session's workspace`)
    return target
  }
}
