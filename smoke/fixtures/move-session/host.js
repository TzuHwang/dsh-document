// Smoke-test fixture: POST a directory to move every live session there, through
// the same Host operation DSH's (experimental) worktree plugin uses.
export const name = 'dsh-document-smoke-move'
export const inject = ['webServer', 'agents', 'workingDirectory']

export function apply(ctx) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    auth: 'required',
    path: '/dsh-document-smoke/move',
    handler: async (req, res) => {
      let directory = ''
      for await (const chunk of req) directory += chunk
      const agents = [...ctx.agents.list()]
      for (const agent of agents) await ctx.workingDirectory.set(agent, directory)
      res.statusCode = agents.length > 0 ? 200 : 404
      res.end()
    },
  }))
}
