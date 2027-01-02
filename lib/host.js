// src/host.ts
import { readFileSync } from "node:fs";
import z from "@deepseek-ai/schemastery";

// src/agent-channel.ts
import { randomUUID } from "node:crypto";
var NoPageError = class extends Error {
  name = "NoPageError";
};
var KEEPALIVE_MS = 2e4;
var AgentChannel = class {
  /** Open streams by page id; a page learns its id from the stream's first event. */
  pages = /* @__PURE__ */ new Map();
  pending = /* @__PURE__ */ new Map();
  keepalive = setInterval(() => {
    for (const page of this.pages.values()) page.write(": keepalive\n\n");
  }, KEEPALIVE_MS);
  /**
   * `GET`: hold the stream open for one page, until it closes or `login` aborts:
   * DSH does not end open responses when a login is revoked.
   */
  connect(req, res, login) {
    if (login.aborted) {
      res.statusCode = 401;
      res.end();
      return;
    }
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive"
    });
    const page = randomUUID();
    res.write(`event: page
data: ${page}

`);
    this.pages.set(page, res);
    const revoked = () => {
      drop();
      res.end();
    };
    const drop = () => {
      login.removeEventListener("abort", revoked);
      if (!this.pages.delete(page)) return;
      for (const [id, call] of this.pending) this.unavailable(id, call, page);
    };
    login.addEventListener("abort", revoked, { once: true });
    req.on("close", drop);
  }
  /** `POST`: one page's answer. */
  reply(reply) {
    const call = this.pending.get(reply.id);
    if (call === void 0) return;
    if (reply.ok) this.settle(reply.id, call, () => call.resolve(reply.value));
    else if (reply.unavailable === true) this.unavailable(reply.id, call, reply.page);
    else this.settle(reply.id, call, () => call.reject(new Error(reply.error)));
  }
  /**
   * Run `operation` on the document `target` in an open DSH page.
   * Rejects with {@link NoPageError} when no page can, and after `timeoutMs` without an answer.
   */
  call(target, operation, timeoutMs, signal) {
    if (this.pages.size === 0) return Promise.reject(new NoPageError("no DSH page is open"));
    const request = { id: randomUUID(), sessionId: target.sessionId, path: target.path, file: target.file, operation };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const call = this.pending.get(request.id);
        if (call !== void 0) this.settle(request.id, call, () => reject(new Error("the DSH page did not answer in time")));
      }, timeoutMs);
      this.pending.set(request.id, { resolve, reject, waiting: new Set(this.pages.keys()), timer });
      signal?.addEventListener("abort", () => {
        const call = this.pending.get(request.id);
        if (call !== void 0) this.settle(request.id, call, () => reject(signal.reason instanceof Error ? signal.reason : new Error("cancelled")));
      }, { once: true });
      const event = `data: ${JSON.stringify(request)}

`;
      for (const page of this.pages.values()) page.write(event);
    });
  }
  dispose() {
    clearInterval(this.keepalive);
    for (const [id, call] of this.pending) this.settle(id, call, () => call.reject(new Error("the plugin stopped")));
    for (const page of this.pages.values()) page.end();
    this.pages.clear();
  }
  unavailable(id, call, page) {
    if (!call.waiting.delete(page)) return;
    if (call.waiting.size === 0) this.settle(id, call, () => call.reject(new NoPageError("no open DSH page shows this session")));
  }
  settle(id, call, finish) {
    this.pending.delete(id);
    clearTimeout(call.timer);
    finish();
  }
};

// src/protocol.ts
var EDITOR_ROUTE = "/dsh-document/editor";
var EDITOR_SCRIPT_ROUTE = "/dsh-document/editor.js";
var THREAD_SCRIPT_ROUTE = "/dsh-document/thread.js";
var WRITE_ROUTE = "/dsh-document/write";
var LOCATE_ROUTE = "/dsh-document/locate";
var MAX_WRITE_BYTES = 32 * 1024 * 1024;
function parseWriteQuery(search) {
  const query = new URLSearchParams(search);
  const sessionId = query.get("sessionId");
  const path = query.get("path");
  const version = query.get("version");
  if (sessionId === null || sessionId === "" || path === null || path === "") return void 0;
  return { sessionId, path, ...version === null ? {} : { version } };
}
var AGENT_ROUTE = "/dsh-document/agent";
var AGENT_REPLY_ROUTE = "/dsh-document/agent/reply";

// src/tools.ts
import { relative, sep } from "node:path";
import { defineTool } from "@deepseek-ai/dsh-tools";

// src/workspace.ts
var SessionNotFoundError = class extends Error {
  name = "SessionNotFoundError";
};
var OutsideWorkspaceError = class extends Error {
  name = "OutsideWorkspaceError";
};
async function locate(host, sessionId, path) {
  const scope = await host.workspaceFiles.scopeOf(sessionId);
  if (scope === void 0) throw new SessionNotFoundError("the session does not exist");
  const root = await host.fs.resolve(scope.workspaceRoot);
  const target = await host.fs.resolve(path, { cwd: scope.workspaceRoot });
  return { root, target, file: host.fs.processPath(target), inside: host.fs.contains(root, target) };
}
var OpenedFiles = class {
  constructor(host) {
    this.host = host;
  }
  host;
  files = /* @__PURE__ */ new Set();
  /** The file a document is opened from. */
  async open(sessionId, path) {
    const { file, inside } = await locate(this.host, sessionId, path);
    if (inside) this.files.add(`${sessionId}\0${file}`);
    return file;
  }
  /** The target of a save; rejects with {@link OutsideWorkspaceError} when the session may not write it. */
  async writable(sessionId, path) {
    const { target, file, inside } = await locate(this.host, sessionId, path);
    if (!inside && !this.files.has(`${sessionId}\0${file}`)) throw new OutsideWorkspaceError(`${path} is outside the session's workspace`);
    return target;
  }
};

// src/tools.ts
var EXTENSIONS = ["doc", "docx", "odt"];
var CALL_TIMEOUT_MS = 18e4;
async function documentPath(host, call, path) {
  const session = call.agent?.session;
  if (session === void 0) throw new Error("this tool runs only in a session");
  const { root, file, inside } = await locate(host, session.id, path);
  if (!inside) throw new OutsideWorkspaceError(`${path} is outside the session's workspace`);
  const inWorkspace = relative(host.fs.processPath(root), file).split(sep).join("/");
  const extension = inWorkspace.slice(inWorkspace.lastIndexOf(".") + 1).toLowerCase();
  if (!EXTENSIONS.includes(extension)) throw new Error(`${path} is not a .doc, .docx or .odt document`);
  return { sessionId: session.id, path: inWorkspace, file };
}
function explain(error) {
  if (error instanceof NoPageError) {
    return new Error(`${error.message}. These tools work in the user's DSH editor: ask the user to open this session in DSH in the browser with Editor mode on.`);
  }
  return error instanceof Error ? error : new Error(String(error));
}
function formatRead(path, read) {
  if (read.total === 0) return `${path} is empty.`;
  const first = read.blocks[0]?.index ?? 1;
  const last = read.blocks.at(-1)?.index ?? first;
  const lines = [`${path}: ${read.total} block(s); showing ${first}\u2013${last}.`];
  if (read.pending > 0) lines.push(`${read.pending} tracked change(s) await the user's review: [-text-] is a pending deletion, [+text+] a pending insertion.`);
  for (const block of read.blocks) {
    const body = block.text.replace(/\n/g, "\n    ");
    lines.push(block.kind === "table" ? `[${block.index}] table ${block.rows}\xD7${block.columns}:
    ${body}` : `[${block.index}] (${block.style}) ${body}`);
  }
  if (last < read.total) lines.push(`\u2026 ${read.total - last} more block(s): read from ${last + 1}.`);
  return lines.join("\n");
}
var range = {
  from: { type: "integer", description: "First block (1-based)." },
  to: { type: "integer", description: "Last block, inclusive." }
};
var scoped = {
  from: { type: "integer", description: "Only in blocks from this one (1-based); whole document when omitted." },
  to: { type: "integer", description: "Only in blocks up to this one, inclusive." },
  matchCase: { type: "boolean", description: "Case-sensitive match; default false." }
};
function registerTools(host, channel, confirmEdits) {
  host.effect(() => host.tools.register(defineTool({
    name: "document_read",
    description: [
      "Read a Word or OpenDocument text document (.doc, .docx, .odt) as the user's editor has it, unsaved changes included.",
      'The body is a list of numbered blocks: paragraphs (with their paragraph style, e.g. "Heading 1") and tables.',
      "Use the block numbers with document_edit. Opens the document in the user's editor if it is not open.",
      "Tracked changes the user has not reviewed yet show inline as [-deleted-] and [+inserted+].",
      "Prefer this over reading the file with other tools: they cannot see unsaved changes and cannot read .doc."
    ].join(" "),
    parameters: {
      path: { type: "string", required: true, description: "The document, relative to the workspace or absolute." },
      ...range
    },
    output: { schema: { type: "string" }, render: (_args, value) => [{ type: "text", text: value }] },
    async execute(args, exec) {
      const call = exec;
      const target = await documentPath(host, call, args.path);
      const read = await channel.call(target, { kind: "read", from: args.from, to: args.to }, CALL_TIMEOUT_MS, call.signal).catch((error) => {
        throw explain(error);
      });
      return formatRead(target.path, read);
    }
  })), "dsh-document: document_read");
  host.effect(() => host.tools.register(defineTool({
    name: "document_edit",
    description: [
      "Edit a Word or OpenDocument text document (.doc, .docx, .odt) in the user's editor, where the change shows at once.",
      "Read it first with document_read for block numbers and style names.",
      "Operations apply in order as one undo step (the user undoes all of them with one Ctrl+Z); if one fails, none is applied.",
      "Block numbers refer to the document as each operation runs: an insert or delete shifts later blocks, so edit from the end backwards.",
      'Paragraph styles take their internal English names as document_read shows them (e.g. "Standard", "Text body", "Heading 1").',
      "The document is saved to its file, in its own format, afterwards.",
      "The edits may be recorded as tracked changes, which the user accepts or rejects one by one; the result says so."
    ].join(" "),
    parameters: {
      path: { type: "string", required: true, description: "The document, relative to the workspace or absolute." },
      operations: {
        type: "array",
        required: true,
        description: "Edits, applied in order.",
        items: {
          oneOf: [
            {
              type: "object",
              additionalProperties: false,
              description: "Replace every occurrence of `find` with `replace` (keeps the surrounding formatting).",
              properties: {
                op: { type: "string", enum: ["replace"], required: true },
                find: { type: "string", required: true },
                replace: { type: "string", required: true },
                ...scoped
              }
            },
            {
              type: "object",
              additionalProperties: false,
              description: "Insert paragraphs, one per line of `text`, after block `after` (0: at the start).",
              properties: {
                op: { type: "string", enum: ["insert"], required: true },
                after: { type: "integer", required: true },
                text: { type: "string", required: true },
                style: { type: "string", description: "Paragraph style of the new paragraphs; otherwise they continue the style of block `after`." }
              }
            },
            {
              type: "object",
              additionalProperties: false,
              description: "Delete paragraphs `from`\u2013`to` (inclusive). Tables cannot be deleted.",
              properties: {
                op: { type: "string", enum: ["delete"], required: true },
                from: { type: "integer", required: true },
                to: { type: "integer", required: true }
              }
            },
            {
              type: "object",
              additionalProperties: false,
              description: "Give paragraphs `from`\u2013`to` a paragraph style.",
              properties: {
                op: { type: "string", enum: ["style"], required: true },
                from: { type: "integer", required: true },
                to: { type: "integer", required: true },
                style: { type: "string", required: true }
              }
            },
            {
              type: "object",
              additionalProperties: false,
              description: "Turn bold / italic / underline on (true) or off (false) for every occurrence of `find`.",
              properties: {
                op: { type: "string", enum: ["format"], required: true },
                find: { type: "string", required: true },
                bold: { type: "boolean" },
                italic: { type: "boolean" },
                underline: { type: "boolean" },
                ...scoped
              }
            }
          ]
        }
      }
    },
    output: { schema: { type: "string" }, render: (_args, value) => [{ type: "text", text: value }] },
    async execute(args, exec) {
      const call = exec;
      const target = await documentPath(host, call, args.path);
      const operations = args.operations;
      const track = confirmEdits();
      const result = await channel.call(target, { kind: "edit", operations, track }, CALL_TIMEOUT_MS, call.signal).catch((error) => {
        throw explain(error);
      });
      return [
        track ? `Edited ${target.path} as tracked changes, as one undo step, and saved it. The user reviews them in the editor and accepts or rejects each one:` : `Edited ${target.path} as one undo step, and saved it:`,
        ...result.applied.map((line) => `- ${line}`),
        `The document now has ${result.total} block(s)${result.pending > 0 ? `, with ${result.pending} tracked change(s) awaiting review` : ""}.`
      ].join("\n");
    }
  })), "dsh-document: document_edit");
}

// src/write-bytes.ts
import { randomBytes } from "node:crypto";
import { rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
var StaleVersionError = class extends Error {
  name = "StaleVersionError";
};
var RENAME_RETRIES = 10;
var RENAME_RETRY_MS = 100;
async function replaceBytes(fs, target, data, expectedVersion) {
  if (expectedVersion !== void 0) {
    const current = await fs.stat(target);
    if (current === void 0 || current.version !== expectedVersion) throw new StaleVersionError("the file changed since it was read");
  }
  const path = fs.processPath(target);
  const mode = await stat(path).then((info) => info.mode & 4095, () => void 0);
  const temp = join(dirname(path), `.${basename(path)}.${randomBytes(4).toString("hex")}.dsh-editor-tmp`);
  await writeFile(temp, data, { flag: "wx", ...mode === void 0 ? {} : { mode } });
  try {
    await renameWithRetry(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
  const written = await fs.stat(target);
  if (written === void 0) throw new Error("the written file disappeared");
  return written.version;
}
async function renameWithRetry(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const code = error.code;
      if (attempt >= RENAME_RETRIES || code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") throw error;
      await new Promise((resolve) => setTimeout(resolve, RENAME_RETRY_MS));
    }
  }
}

// src/host.ts
var name = "dsh-document";
var inject = ["webServer", "fs", "workspaceFiles", "tools"];
var Config = z.object({
  zetaofficeUrl: z.string().default("https://cdn.zetaoffice.net/zetaoffice_latest/").description("Base URL of the ZetaOffice (LibreOffice WebAssembly) build, ending in /."),
  zetajsUrl: z.string().default("https://cdn.jsdelivr.net/npm/zetajs@1.2.0/source/").description("Base URL of zetajs's source/ directory, ending in /."),
  cjkFontUrl: z.string().default("https://cdn.jsdelivr.net/gh/notofonts/noto-cjk@Sans2.004/Sans/SubsetOTF/TC/NotoSansTC-Regular.otf").description("A CJK font installed into LibreOffice before it starts; empty for none."),
  confirmEdits: z.boolean().default(true).description("Record the AI's document edits as tracked changes, for the user to accept or reject one by one.").volatile()
});
var HttpError = class extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
  status;
};
function sendJson(res, status, body) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(body));
}
async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_WRITE_BYTES) throw new HttpError(413, "too-large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
function sendError(res, error, fallback) {
  if (error instanceof HttpError) sendJson(res, error.status, { error: error.message });
  else if (error instanceof SessionNotFoundError) sendJson(res, 404, { error: "session-not-found" });
  else if (error instanceof OutsideWorkspaceError) sendJson(res, 403, { error: "outside-workspace" });
  else if (error instanceof StaleVersionError) sendJson(res, 409, { error: "stale" });
  else {
    const code = error?.code;
    sendJson(res, 500, { error: typeof code === "string" ? code : fallback });
  }
}
async function locateDocument(opened, req, res) {
  if (req.method !== "GET") {
    res.setHeader("allow", "GET");
    sendJson(res, 405, { error: "method-not-allowed" });
    return;
  }
  try {
    const request = parseWriteQuery(new URL(req.url ?? "", "http://host").search);
    if (request === void 0) throw new HttpError(400, "bad-request");
    sendJson(res, 200, { file: await opened.open(request.sessionId, request.path) });
  } catch (error) {
    sendError(res, error, "locate-failed");
  }
}
async function save(ctx, opened, req, res) {
  if (req.method !== "POST") {
    res.setHeader("allow", "POST");
    sendJson(res, 405, { error: "method-not-allowed" });
    return;
  }
  try {
    const request = parseWriteQuery(new URL(req.url ?? "", "http://host").search);
    if (request === void 0) throw new HttpError(400, "bad-request");
    const data = await readBody(req);
    const target = await opened.writable(request.sessionId, request.path);
    const info = await ctx.fs.stat(target);
    if (info !== void 0 && info.type !== "file") throw new HttpError(400, "not-a-file");
    sendJson(res, 200, { version: await replaceBytes(ctx.fs, target, data, request.version) });
  } catch (error) {
    sendError(res, error, "write-failed");
  }
}
function editorPage(config) {
  const json = JSON.stringify(config).replace(/</g, "\\u003c");
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>dsh-document</title>
<style>html, body { margin: 0; height: 100%; overflow: hidden; background: #fff; } #qtcanvas { display: block; width: 100%; height: 100%; border: 0; outline: none; }</style>
<script>window.__DSH_DOCUMENT__ = ${json}</script>
</head>
<body>
<canvas id="qtcanvas" tabindex="-1" oncontextmenu="event.preventDefault()"></canvas>
<script type="module" src="editor.js"></script>
</body>
</html>
`;
}
function apply(ctx, config) {
  const register = (path, handler) => {
    ctx.effect(() => ctx.webServer.register({
      kind: "exact",
      auth: "required",
      path,
      handler: async (req, res, peer) => {
        if (peer?.principal.kind !== "owner") {
          res.statusCode = 403;
          res.end();
          return;
        }
        await handler(req, res, peer);
      }
    }), `dsh-document: ${path}`);
  };
  const asset = (file) => readFileSync(new URL(`./editor/${file}`, import.meta.url), "utf8");
  const pages = [
    [EDITOR_ROUTE, editorPage(config), {
      "content-type": "text/html; charset=utf-8",
      "document-isolation-policy": "isolate-and-credentialless"
    }],
    [EDITOR_SCRIPT_ROUTE, asset("page.js"), { "content-type": "text/javascript; charset=utf-8" }],
    [THREAD_SCRIPT_ROUTE, asset("thread.js"), { "content-type": "text/javascript; charset=utf-8" }]
  ];
  for (const [path, body, headers] of pages) {
    register(path, async (req, res) => {
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.statusCode = 405;
        res.setHeader("allow", "GET, HEAD");
        res.end();
        return;
      }
      for (const [header, value] of Object.entries(headers)) res.setHeader(header, value);
      res.setHeader("cache-control", "no-cache");
      res.end(req.method === "HEAD" ? void 0 : body);
    });
  }
  const opened = new OpenedFiles(ctx);
  register(LOCATE_ROUTE, (req, res) => locateDocument(opened, req, res));
  register(WRITE_ROUTE, (req, res) => save(ctx, opened, req, res));
  const channel = new AgentChannel();
  ctx.effect(() => () => channel.dispose(), "dsh-document: agent channel");
  register(AGENT_ROUTE, async (req, res, peer) => {
    if (req.method !== "GET") {
      res.statusCode = 405;
      res.setHeader("allow", "GET");
      res.end();
      return;
    }
    channel.connect(req, res, peer.signal);
  });
  register(AGENT_REPLY_ROUTE, async (req, res) => {
    if (req.method !== "POST") {
      res.setHeader("allow", "POST");
      sendJson(res, 405, { error: "method-not-allowed" });
      return;
    }
    try {
      channel.reply(JSON.parse((await readBody(req)).toString("utf8")));
      res.statusCode = 204;
      res.end();
    } catch {
      sendJson(res, 400, { error: "bad-request" });
    }
  });
  registerTools(ctx, channel, () => config.confirmEdits.get() !== false);
}
export {
  Config,
  apply,
  inject,
  locateDocument,
  name,
  save
};
//# sourceMappingURL=host.js.map
