/* global Zotero, Services */
/*
 * Claude Bridge for Zotero
 *
 * Registers an MCP (Model Context Protocol) endpoint on Zotero's built-in
 * local HTTP server: http://127.0.0.1:23119/claude-bridge/mcp
 *
 * Transport: MCP "Streamable HTTP" in stateless JSON mode (every POST gets a
 * single application/json response, no SSE). No API key is needed because the
 * server only listens on localhost and Zotero itself rejects requests with a
 * non-local Host header (DNS rebinding) and requests coming from web pages.
 */

Zotero.ClaudeBridge = new function () {
  const ENDPOINT = "/claude-bridge/mcp";
  const INFO_ENDPOINT = "/claude-bridge/info";
  const PREF_READONLY = "extensions.zotero-claude-bridge.readOnly";
  const PREF_MAILBOX = "extensions.zotero-claude-bridge.mailbox";
  const PREF_EXTENSIONS = "extensions.zotero-claude-bridge.extensions";
  const SERVER_NAME = "zotero";
  const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
  const MAX_TEXT = 200000;
  const QUERY_MAX_TEXT = 180000; // a query answer is cut at whole rows, below MAX_TEXT

  let version = "0.0.0";

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  this.init = function ({ version: v }) {
    version = v;
    // Zotero's server lacks a few codes MCP uses
    Zotero.Server.responseCodes[202] = Zotero.Server.responseCodes[202] || "Accepted";
    Zotero.Server.responseCodes[405] = Zotero.Server.responseCodes[405] || "Method Not Allowed";

    const self = this;
    const McpEndpoint = function () {};
    McpEndpoint.prototype = {
      supportedMethods: ["GET", "POST", "DELETE"],
      supportedDataTypes: ["application/json"],
      permitBookmarklet: false,
      init: function (req) {
        return self.handleHttp(req);
      },
    };
    Zotero.Server.Endpoints[ENDPOINT] = McpEndpoint;

    const InfoEndpoint = function () {};
    InfoEndpoint.prototype = {
      supportedMethods: ["GET"],
      permitBookmarklet: false,
      init: function (req) {
        return [200, "application/json", JSON.stringify({
          name: "zotero-claude-bridge",
          version,
          zotero: Zotero.version,
          mcp: `http://127.0.0.1:${Zotero.Prefs.get("httpServer.port") || 23119}${ENDPOINT}`,
          readOnly: isReadOnly(),
          tools: allTools().map((t) => t.name),
        })];
      },
    };
    Zotero.Server.Endpoints[INFO_ENDPOINT] = InfoEndpoint;

    // Folder mailbox: off by default, follows the pref live (Config Editor)
    mailboxObserver = Zotero.Prefs.registerObserver(PREF_MAILBOX, () => syncMailbox(), true);
    syncMailbox();
  };

  this.shutdown = function () {
    delete Zotero.Server.Endpoints[ENDPOINT];
    delete Zotero.Server.Endpoints[INFO_ENDPOINT];
    if (mailboxObserver) Zotero.Prefs.unregisterObserver(mailboxObserver);
    mailboxObserver = null;
    mailboxRunning = false;
    if (snapObserver) Zotero.Notifier.unregisterObserver(snapObserver);
    snapObserver = null;
    closeSnapshot().catch(() => {});
  };

  // ---------------------------------------------------------------------------
  // Folder mailbox (no MCP needed)
  //
  // <Zotero data directory>/claude-bridge/
  //   inbox/<id>.json    request  {"id": "...", "tool": "search_items", "arguments": {...}}
  //   outbox/<id>.json   response {"id", "tool", "ok", "result" | "text", "finished"}
  //   status.json        heartbeat {"version", "zotero", "updated", "readOnly", "tools"}
  //
  // Lets Claude use the tools from anywhere that can read and write files in the
  // Zotero data directory, e.g. Claude Desktop chat with access to that folder.
  // OFF by default (extensions.zotero-claude-bridge.mailbox). While off, the plugin
  // never touches the folder. While on, it checks inbox/ every 1.5 s, writes a
  // heartbeat every 30 s, and export_markdown may only write inside the folder.
  // ---------------------------------------------------------------------------

  let mailboxRunning = false;
  let mailboxGeneration = 0;
  let mailboxObserver = null;

  function mailboxBase() {
    return pu().join(Zotero.DataDirectory.dir, "claude-bridge");
  }

  function syncMailbox() {
    const on = !!Zotero.Prefs.get(PREF_MAILBOX, true);
    if (on && !mailboxRunning) {
      startMailbox().catch((e) => Zotero.logError(e));
    } else if (!on && mailboxRunning) {
      mailboxRunning = false;
      // Let clients see at once that the mailbox is closed
      io().remove(pu().join(mailboxBase(), "status.json"), { ignoreAbsent: true }).catch(() => {});
    }
  }

  async function startMailbox() {
    const gen = ++mailboxGeneration;
    const base = mailboxBase();
    const inbox = pu().join(base, "inbox");
    const outbox = pu().join(base, "outbox");
    await io().makeDirectory(inbox, { createAncestors: true, ignoreExisting: true });
    await io().makeDirectory(outbox, { createAncestors: true, ignoreExisting: true });
    await Zotero.File.putContentsAsync(pu().join(base, "README.md"), MAILBOX_README);
    mailboxRunning = true;
    let lastBeat = 0;
    let lastCleanup = 0;
    const pending = new Map(); // unreadable request file -> first seen
    while (mailboxRunning && gen === mailboxGeneration) {
      try {
        const now = Date.now();
        if (now - lastBeat > 30000) {
          lastBeat = now;
          await writeAtomic(pu().join(base, "status.json"), JSON.stringify({
            plugin: "zotero-claude-bridge",
            version,
            zotero: Zotero.version,
            updated: new Date(now).toISOString(),
            readOnly: isReadOnly(),
            tools: allTools().map((t) => t.name),
          }, null, 1));
        }
        if (now - lastCleanup > 600000) {
          lastCleanup = now;
          for (const f of await io().getChildren(outbox)) {
            const st = await io().stat(f);
            if (now - st.lastModified > 86400000) await io().remove(f, { ignoreAbsent: true });
          }
        }
        const files = (await io().getChildren(inbox))
          .filter((f) => f.endsWith(".json"))
          .sort();
        for (const file of files) {
          if (!mailboxRunning || gen !== mailboxGeneration) break;
          await handleMailboxFile(file, outbox, pending);
        }
      } catch (e) {
        Zotero.debug("[Claude Bridge] mailbox: " + e);
      }
      await Zotero.Promise.delay(1500);
    }
  }

  async function handleMailboxFile(file, outbox, pending) {
    const name = pu().filename(file).replace(/\.json$/, "");
    let req;
    try {
      req = JSON.parse(await Zotero.File.getContentsAsync(file));
    } catch (e) {
      // Possibly still being written: give it a few seconds before answering with an error
      const first = pending.get(file) || Date.now();
      pending.set(file, first);
      if (Date.now() - first < 5000) return;
      req = { id: name, _error: "Request is not valid JSON: " + e.message };
    }
    pending.delete(file);
    await io().remove(file, { ignoreAbsent: true });

    let id = String((req && req.id) || name).replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 80) || "request";
    const out = { id, tool: req && req.tool, ok: false, started: new Date().toISOString() };
    if (req._error) {
      out.text = req._error;
    } else if (!req.tool) {
      out.text = 'Missing "tool". Write {"id": "...", "tool": "<name>", "arguments": {...}}; ' +
        'use "tool": "list_tools" to get every tool with its parameters.';
    } else if (req.tool === "list_tools") {
      out.ok = true;
      out.result = allTools().map(({ name, description, inputSchema, write }) => ({
        name, description, write: !!write, parameters: inputSchema,
      }));
    } else {
      const args = req.arguments || {};
      // Requests from the mailbox may only export inside the mailbox folder
      const base = mailboxBase();
      let blocked = null;
      if (req.tool === "export_markdown") {
        const folder = pu().normalize(String(args.folder || ""));
        if (!(folder === base || folder.startsWith(base + "/") || folder.startsWith(base + "\\"))) {
          blocked = `Through the mailbox, export_markdown can only write inside ${base} ` +
            `(for example ${pu().join(base, "kb", "my-topic")}).`;
        }
      }
      const r = blocked ? toolError(blocked) : await callTool({ name: req.tool, arguments: args });
      const text = (r.content || []).map((c) => c.text).join("\n");
      out.ok = !r.isError;
      try {
        out.result = JSON.parse(text);
      } catch (e) {
        out.text = text;
      }
    }
    out.finished = new Date().toISOString();
    await writeAtomic(pu().join(outbox, id + ".json"), JSON.stringify(out, null, 1));
  }

  async function writeAtomic(path, text) {
    const tmp = path + ".tmp";
    await Zotero.File.putContentsAsync(tmp, text);
    await io().move(tmp, path);
  }

  const MAILBOX_README = `# Claude Bridge for Zotero: folder mailbox

The Zotero plugin "Claude Bridge for Zotero" watches this folder while Zotero is running.
It lets Claude (for example in Claude Desktop chat, with access to this folder) use your
Zotero library without any MCP server or API key.

- Write a request to inbox/<id>.json:
    {"id": "abc123", "tool": "search_items", "arguments": {"query": "hybrid bonding"}}
- The answer appears in outbox/<id>.json within a second or two (adding papers can take ~30 s):
    {"id": "abc123", "tool": "search_items", "ok": true, "result": {...}}
- {"id": "...", "tool": "list_tools"} lists every tool and its parameters.
- status.json is refreshed every 30 seconds while the mailbox is on.
- The mailbox is off by default. Turn it on or off in Zotero: Settings → Advanced → Config Editor →
  extensions.zotero-claude-bridge.mailbox. While it is off, Zotero does not look at this folder.
- Through the mailbox, export_markdown can only write inside this folder.

Nothing here is ever deleted from your library: the tools only read and add.
Answers older than one day are removed from outbox/ automatically.
https://github.com/ChanglinWu/zotero-claude-bridge
`;

  // ---------------------------------------------------------------------------
  // HTTP / JSON-RPC
  // ---------------------------------------------------------------------------

  this.handleHttp = async function (req) {
    // Defense in depth: refuse anything that looks like it came from a web page.
    if (req.headers && req.headers.origin) {
      return [403, "text/plain", "Browser requests are not allowed\n"];
    }
    if (req.method === "GET") {
      // No server-initiated SSE stream in stateless mode
      return [405, { "Content-Type": "text/plain", Allow: "POST" }, "Use POST\n"];
    }
    if (req.method === "DELETE") {
      return [200, "text/plain", "ok\n"];
    }
    const msg = req.data;
    if (!msg || typeof msg !== "object") {
      return jsonResponse(rpcError(null, -32700, "Parse error"));
    }
    if (Array.isArray(msg)) {
      const out = [];
      for (const m of msg) {
        const r = await this.handleMessage(m);
        if (r) out.push(r);
      }
      return out.length ? jsonResponse(out) : 202;
    }
    const r = await this.handleMessage(msg);
    return r ? jsonResponse(r) : 202;
  };

  function jsonResponse(obj) {
    return [200, "application/json; charset=utf-8", JSON.stringify(obj)];
  }

  function rpcError(id, code, message) {
    return { jsonrpc: "2.0", id: id === undefined ? null : id, error: { code, message } };
  }

  function rpcResult(id, result) {
    return { jsonrpc: "2.0", id, result };
  }

  this.handleMessage = async function (msg) {
    const { id, method, params } = msg;
    const isNotification = id === undefined || id === null;
    if (!method) {
      // A response from the client (we never send requests) - ignore
      return null;
    }
    try {
      switch (method) {
        case "initialize": {
          const asked = params && params.protocolVersion;
          return rpcResult(id, {
            protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: SERVER_NAME, title: "Zotero (Claude Bridge)", version },
            instructions:
              "This server is the user's local Zotero library. Call library_map first: it returns the user's " +
              "own guide to the library (if any) and a compact collection tree with keys, so there is no need " +
              "to list everything. Then use search_items (limited to a collection key) / get_item / " +
              "get_fulltext to read it. search_annotations finds what the user highlighted or commented.  To save a paper, prefer add_by_identifier with a DOI, " +
              "arXiv ID, ISBN or PMID (Zotero fetches the full metadata and open-access PDF " +
              "itself); fall back to add_item only when no identifier exists. Pass a collection " +
              "name to file it. To read several papers, use read_items once (with query for just the relevant " +
              "passages) instead of calling get_fulltext repeatedly; export_markdown puts texts in a local folder. " +
              "For counts, comparisons and screening over the whole library use query (SQL on a read-only copy). " +
              "For LaTeX, export_citations (format 'bibtex', by keys or collection) returns BibTeX whose entry keys are " +
              "the items' citation keys; export_bib_file writes the .bib file. citation_counts looks counts up online. " +
              "For many changes at once use batch_plan, then batch_apply_additions or batch_apply_changes. Nothing is ever deleted. " +
              "Item keys are 8-character IDs like 'ABCD2345'.",
          });
        }
        case "ping":
          return isNotification ? null : rpcResult(id, {});
        case "tools/list":
          return rpcResult(id, {
            tools: allTools().map(({ name, title, description, inputSchema, annotations }) => ({
              name, title, description, inputSchema, annotations,
            })),
          });
        case "tools/call":
          return rpcResult(id, await callTool(params || {}));
        case "resources/list":
          return rpcResult(id, { resources: [] });
        case "prompts/list":
          return rpcResult(id, { prompts: [] });
        default:
          if (isNotification) return null; // notifications/initialized, cancelled, ...
          return rpcError(id, -32601, "Method not found: " + method);
      }
    } catch (e) {
      Zotero.logError(e);
      return isNotification ? null : rpcError(id, -32603, String(e && e.message || e));
    }
  };

  // Calls that take longer than JOB_WAIT_MS return a job id and keep running in Zotero;
  // get_job collects the result. Keeps clients from timing out on big imports.
  const JOB_WAIT_MS = 45000;
  const jobs = new Map(); // id -> { tool, started, done, result }

  async function callTool({ name, arguments: args }) {
    if (name === "get_job") return runTool({ name, arguments: args });
    const job = { tool: name, started: new Date().toISOString(), done: false, result: null };
    const promise = runTool({ name, arguments: args }).then((r) => {
      job.done = true;
      job.finished = new Date().toISOString();
      job.result = r;
      return r;
    });
    let timer;
    const late = new Promise((resolve) => {
      timer = setTimeoutCompat(() => resolve(null), JOB_WAIT_MS);
    });
    const first = await Promise.race([promise, late]);
    clearTimeoutCompat(timer);
    if (first) return first;
    const id = "job-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6);
    jobs.set(id, job);
    // forget finished jobs after an hour
    for (const [k, j] of jobs) {
      if (j.done && Date.now() - Date.parse(j.finished) > 3600000) jobs.delete(k);
    }
    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          status: "running",
          job_id: id,
          tool: name,
          message: `Still working in Zotero (over ${JOB_WAIT_MS / 1000} s). Call get_job with this job_id ` +
            "to get the result; it keeps running even if you do other things meanwhile.",
        }, null, 1),
      }],
    };
  }

  // Zotero sometimes never reports the end of an import or a file search (seen with publisher PDFs).
  // Wait this long at most, then go on with what is there; the work itself keeps running in Zotero.
  const STEP_WAIT_MS = 40000;
  const TIMED_OUT = Symbol("timed out");
  async function waitAtMost(promise, ms) {
    let timer;
    const late = new Promise((resolve) => { timer = setTimeoutCompat(() => resolve(TIMED_OUT), ms); });
    promise.catch(() => {}); // a late failure must not become an unhandled rejection
    try {
      return await Promise.race([promise, late]);
    } finally {
      clearTimeoutCompat(timer);
    }
  }

  function setTimeoutCompat(fn, ms) {
    const t = Components.classes["@mozilla.org/timer;1"].createInstance(Components.interfaces.nsITimer);
    t.initWithCallback({ notify: fn }, ms, Components.interfaces.nsITimer.TYPE_ONE_SHOT);
    return t;
  }

  function clearTimeoutCompat(t) {
    if (t) t.cancel();
  }

  // Tools of other Zotero plugins. A plugin offers them in a Map:
  //   Zotero.ClaudeBridgeExtensions.set(pluginID, { name, version, tools: [{ name, title, description,
  //     inputSchema, annotations, write, run }] })
  // Read at every call, so load order and reloads do not matter. Only plugins listed in PREF_EXTENSIONS
  // count, a name that is already taken is skipped, and a tool not marked read-only counts as writing.
  function allTools() {
    const tools = [...TOOLS], names = new Set(TOOLS.map((t) => t.name));
    const allowed = String(Zotero.Prefs.get(PREF_EXTENSIONS, true) || "").split(/[\s,]+/).filter(Boolean);
    for (const id of allowed) {
      let offered;
      try { offered = Zotero.ClaudeBridgeExtensions?.get(id)?.tools; } catch (e) { Zotero.logError(e); }
      if (!Array.isArray(offered)) continue;
      for (const t of offered) {
        if (!t || typeof t.name !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(t.name) || names.has(t.name) ||
            typeof t.run !== "function" || t.inputSchema?.type !== "object") continue;
        names.add(t.name);
        tools.push({
          name: t.name, title: t.title, description: String(t.description || ""), inputSchema: t.inputSchema,
          annotations: t.annotations, write: !!t.write || t.annotations?.readOnlyHint !== true, run: (a) => t.run(a),
        });
      }
    }
    return tools;
  }

  async function runTool({ name, arguments: args }) {
    const tool = allTools().find((t) => t.name === name);
    if (!tool) {
      return toolError("Unknown tool: " + name);
    }
    if (tool.write && isReadOnly()) {
      return toolError(
        "Zotero Claude Bridge is in read-only mode (" + PREF_READONLY + " = true). " +
        "Ask the user to turn it off in Zotero's Config Editor to allow changes."
      );
    }
    try {
      await refreshHidden();
      const result = await tool.run(args || {});
      let text = typeof result === "string" ? result : JSON.stringify(result);
      if (text.length > MAX_TEXT) {
        text = text.slice(0, MAX_TEXT) + "\n…[truncated]";
      }
      return { content: [{ type: "text", text }] };
    } catch (e) {
      Zotero.debug("[Claude Bridge] tool " + name + " failed: " + e);
      return toolError(String(e && e.message || e));
    }
  }

  function toolError(text) {
    return { content: [{ type: "text", text }], isError: true };
  }

  function isReadOnly() {
    return !!Zotero.Prefs.get(PREF_READONLY, true);
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  function getLibraryID(args) {
    if (args.library_id === undefined || args.library_id === null || args.library_id === "") {
      return Zotero.Libraries.userLibraryID;
    }
    const id = parseInt(args.library_id);
    if (!Zotero.Libraries.exists(id)) throw new Error("No library with ID " + args.library_id);
    return id;
  }

  function assertEditable(libraryID) {
    if (!Zotero.Libraries.get(libraryID).editable) {
      throw new Error("Library " + libraryID + " is read-only");
    }
  }

  async function getItemByKey(libraryID, key) {
    if (!key) throw new Error("item key is required");
    key = String(key).trim();
    let item = Zotero.Items.getByLibraryAndKey(libraryID, key);
    if (!item) {
      // try every library
      for (const lib of Zotero.Libraries.getAll()) {
        item = Zotero.Items.getByLibraryAndKey(lib.libraryID, key);
        if (item) break;
      }
    }
    if (!item || hid.has(item.id)) throw new Error("No item with key " + key);
    await item.loadAllData();
    return item;
  }

  function field(item, name) {
    try {
      return item.getField(name) || "";
    } catch (e) {
      return "";
    }
  }

  function creatorNames(item, max = 6) {
    const names = item.getCreatorsJSON().map((c) =>
      c.name || [c.lastName, c.firstName].filter(Boolean).join(", ")
    );
    if (names.length > max) {
      return names.slice(0, max - 1).concat(`… +${names.length - max} more, ${names[names.length - 1]}`);
    }
    return names;
  }

  function year(item) {
    const d = field(item, "date");
    if (!d) return "";
    const parsed = Zotero.Date.strToDate(d);
    return parsed && parsed.year ? String(parsed.year) : d;
  }

  function selectURI(item) {
    const lib = Zotero.Libraries.get(item.libraryID);
    const prefix = lib.libraryType === "group" ? `groups/${lib.groupID}` : "library";
    return `zotero://select/${prefix}/items/${item.key}`;
  }

  function summarize(item) {
    const out = {
      key: item.key,
      itemType: item.itemType,
      title: field(item, "title"),
      creators: creatorNames(item),
      year: year(item),
    };
    const pub = field(item, "publicationTitle") || field(item, "proceedingsTitle") ||
      field(item, "bookTitle") || field(item, "repository") || field(item, "publisher");
    if (pub) out.publication = pub;
    const doi = field(item, "DOI");
    if (doi) out.DOI = doi;
    if (item.libraryID !== Zotero.Libraries.userLibraryID) out.libraryID = item.libraryID;
    out.dateAdded = item.dateAdded;
    return out;
  }

  function toTopLevel(items) {
    const seen = new Set();
    const out = [];
    for (let item of items) {
      if (!item || hid.has(item.id)) continue;
      if (!item.isTopLevelItem()) {
        item = Zotero.Items.get(item.parentItemID);
        if (!item) continue;
      }
      if (item.deleted || seen.has(item.id) || hid.has(item.id)) continue;
      if (item.isAnnotation && item.isAnnotation()) continue;
      seen.add(item.id);
      out.push(item);
    }
    return out;
  }

  function htmlToText(html) {
    if (!html) return "";
    let s = String(html)
      .replace(/<\s*br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|h[1-6]|li|blockquote|tr)>/gi, "\n")
      .replace(/<li[^>]*>/gi, "- ")
      .replace(/<[^>]+>/g, "");
    s = Zotero.Utilities.unescapeHTML(s);
    return s.replace(/\n{3,}/g, "\n\n").trim();
  }

  function escapeHTML(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  // Very small Markdown -> HTML for notes (headings, lists, bold/italic, code, links, paragraphs)
  function markdownToHTML(md) {
    const inline = (t) => escapeHTML(t)
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^*])\*([^*]+)\*/g, "$1<em>$2</em>")
      .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2">$1</a>');
    const lines = String(md).replace(/\r\n/g, "\n").split("\n");
    const out = [];
    let list = null;
    let para = [];
    const flushPara = () => {
      if (para.length) out.push("<p>" + para.map(inline).join("<br/>") + "</p>");
      para = [];
    };
    const closeList = () => {
      if (list) out.push(`</${list}>`);
      list = null;
    };
    for (const line of lines) {
      let m;
      if ((m = line.match(/^(#{1,6})\s+(.*)$/))) {
        flushPara(); closeList();
        out.push(`<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`);
      } else if ((m = line.match(/^\s*[-*+]\s+(.*)$/)) || (m = line.match(/^\s*\d+[.)]\s+(.*)$/))) {
        flushPara();
        const type = /^\s*\d/.test(line) ? "ol" : "ul";
        if (list !== type) { closeList(); out.push(`<${type}>`); list = type; }
        out.push(`<li>${inline(m[1])}</li>`);
      } else if (!line.trim()) {
        flushPara(); closeList();
      } else {
        closeList();
        para.push(line);
      }
    }
    flushPara(); closeList();
    return out.join("\n");
  }

  function noteHTML(content, title) {
    const body = /^\s*</.test(content) ? content : markdownToHTML(content);
    const head = title ? `<h1>${escapeHTML(title)}</h1>\n` : "";
    return `<div data-schema-version="9">${head}${body}</div>`;
  }

  function collectionPath(col) {
    const parts = [col.name];
    let p = col.parentID ? Zotero.Collections.get(col.parentID) : null;
    while (p) {
      parts.unshift(p.name);
      p = p.parentID ? Zotero.Collections.get(p.parentID) : null;
    }
    return parts.join("/");
  }

  /**
   * Find a collection by key, exact path ("Parent/Child") or name (case-insensitive).
   * If create is true and nothing matches, the (path of) collection(s) is created.
   */
  async function resolveCollection(libraryID, ref, create) {
    if (ref === undefined || ref === null || ref === "") return null;
    ref = String(ref).trim();
    const byKey = Zotero.Collections.getByLibraryAndKey(libraryID, ref);
    if (byKey && !byKey.deleted) return byKey;
    const all = Zotero.Collections.getByLibrary(libraryID, true).filter((c) => !c.deleted);
    const lower = ref.toLowerCase().replace(/^\/+|\/+$/g, "");
    let hit = all.find((c) => collectionPath(c).toLowerCase() === lower);
    if (!hit) {
      const byName = all.filter((c) => c.name.toLowerCase() === lower);
      if (byName.length === 1) hit = byName[0];
      else if (byName.length > 1) {
        throw new Error(`Collection name "${ref}" is ambiguous: ` +
          byName.map((c) => `${collectionPath(c)} (${c.key})`).join(", "));
      }
    }
    if (hit) return hit;
    if (!create) throw new Error(`No collection "${ref}". Use list_collections to see them.`);
    // create path segments as needed
    let parent = null;
    for (const name of ref.replace(/^\/+|\/+$/g, "").split("/").filter((s) => s.trim())) {
      const children = parent
        ? Zotero.Collections.getByParent(parent.id).filter((c) => !c.deleted)
        : Zotero.Collections.getByLibrary(libraryID, false).filter((c) => !c.deleted);
      let next = children.find((c) => c.name.toLowerCase() === name.trim().toLowerCase());
      if (!next) {
        next = new Zotero.Collection();
        next.libraryID = libraryID;
        next.name = name.trim();
        if (parent) next.parentID = parent.id;
        await next.saveTx();
      }
      parent = next;
    }
    return parent;
  }

  async function addTags(item, tags) {
    if (!tags) return;
    for (const t of [].concat(tags)) {
      if (t && String(t).trim()) item.addTag(String(t).trim());
    }
  }

  async function findExisting(libraryID, ident) {
    // DOIs are case-insensitive, but the search's "is" operator is not: search with
    // "contains" (case-insensitive) and then require an exact case-insensitive match.
    const sameDOI = (want) => (i) => field(i, "DOI").trim().toLowerCase() === want.toLowerCase();
    const tries = [];
    if (ident.DOI) tries.push(["DOI", "contains", ident.DOI, sameDOI(ident.DOI)]);
    if (ident.arXiv) {
      const arxivDOI = "10.48550/arXiv." + ident.arXiv;
      tries.push(["DOI", "contains", arxivDOI, sameDOI(arxivDOI)]);
      tries.push(["url", "contains", "arxiv.org/abs/" + ident.arXiv]);
      tries.push(["extra", "contains", "arXiv:" + ident.arXiv]);
    }
    if (ident.ISBN) tries.push(["ISBN", "contains", ident.ISBN]);
    if (ident.PMID) tries.push(["extra", "contains", "PMID: " + ident.PMID]);
    for (const [f, op, v, check] of tries) {
      const s = new Zotero.Search();
      s.libraryID = libraryID;
      s.addCondition(f, op, v);
      s.addCondition("deleted", "false");
      try {
        const ids = await s.search();
        let items = toTopLevel(await Zotero.Items.getAsync(ids)).filter((i) => i.isRegularItem());
        if (check) items = items.filter(check);
        if (items.length) return items[0];
      } catch (e) {
        // unsupported field condition on this Zotero version - skip
      }
    }
    return null;
  }

  // Other items with the same title (and year, if both have one): likely duplicates that
  // the identifier check could not catch, e.g. an older copy saved without a DOI.
  async function sameTitleItems(item) {
    const norm = (t) => String(t || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    const title = norm(field(item, "title"));
    if (title.length < 12) return [];
    const s = new Zotero.Search();
    s.libraryID = item.libraryID;
    s.addCondition("title", "contains", field(item, "title").slice(0, 60));
    s.addCondition("deleted", "false");
    const y = year(item);
    return toTopLevel(await Zotero.Items.getAsync(await s.search()))
      .filter((i) => i.id !== item.id && i.isRegularItem() && norm(field(i, "title")) === title &&
        (!y || !year(i) || year(i) === y))
      .map((i) => i.key);
  }

  // ----- annotations -----

  const ANNOTATION_TYPES = { 1: "highlight", 2: "note", 3: "image", 4: "ink", 5: "underline", 6: "text" };
  const ANNOTATION_COLORS = {
    yellow: "#ffd400", red: "#ff6666", green: "#5fb236", blue: "#2ea8e5",
    purple: "#a28ae5", magenta: "#e56eee", orange: "#f19837", gray: "#aaaaaa",
  };

  function colorName(hex) {
    const h = String(hex || "").toLowerCase();
    return Object.keys(ANNOTATION_COLORS).find((n) => ANNOTATION_COLORS[n] === h) || h;
  }

  // Text taken from PDFs has line breaks, ligatures and stray spaces (also between CJK characters)
  function foldText(t) {
    return String(t || "").normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
  }

  function matchesWords(haystack, words) {
    const plain = foldText(haystack);
    const tight = plain.replace(/[\s-]+/g, "");
    return words.every((w) => plain.includes(w) || tight.includes(w.replace(/[\s-]+/g, "")));
  }

  // ----- library guide: a standalone note in My Library tagged "zotero-map" -----

  const GUIDE_TAG = "zotero-map";

  async function findGuideNotes() {
    const s = new Zotero.Search();
    s.libraryID = Zotero.Libraries.userLibraryID;
    s.addCondition("tag", "is", GUIDE_TAG);
    s.addCondition("itemType", "is", "note");
    s.addCondition("deleted", "false");
    const notes = (await Zotero.Items.getAsync(await s.search())).filter((n) => n.isNote() && !n.parentItemID);
    notes.sort((x, y) => (y.dateModified > x.dateModified ? 1 : -1));
    return notes;
  }

  // ----- folder notes: one standalone note per collection, tagged "collection-summary" -----
  // They say what a collection holds, so that an agent can decide where to look. Papers come and go, so
  // the text names no papers; whether a note is out of date is worked out live from a record kept
  // beside the database (which items and subcollections were there when the note was written).

  const FOLDER_TAG = "collection-summary";

  // collection id -> [notes], latest first
  async function findFolderNotes(libraryID) {
    const s = new Zotero.Search();
    s.libraryID = libraryID;
    s.addCondition("tag", "is", FOLDER_TAG);
    s.addCondition("itemType", "is", "note");
    s.addCondition("deleted", "false");
    const notes = (await Zotero.Items.getAsync(await s.search())).filter((n) => n.isNote() && !n.parentItemID && vis(n));
    notes.sort((x, y) => (y.dateModified > x.dateModified ? 1 : -1));
    const map = new Map();
    for (const n of notes) {
      for (const id of n.getCollections()) {
        if (!map.has(id)) map.set(id, []);
        map.get(id).push(n);
      }
    }
    return map;
  }

  // the text below the heading
  function folderNoteText(note) {
    const t = htmlToText(note.getNote());
    const k = t.indexOf("\n");
    return (k < 0 ? "" : t.slice(k + 1)).replace(/\n{2,}/g, "\n").trim();
  }

  function textHash(t) {
    let h = 5381;
    for (const ch of String(t).replace(/\s+/g, " ").trim()) h = ((h * 33) ^ ch.codePointAt(0)) >>> 0;
    return h.toString(36);
  }

  function folderRecordFile() {
    return pu().join(Zotero.DataDirectory.dir, "claude-bridge-folder-notes.json");
  }

  async function readFolderRecords() {
    try {
      return JSON.parse(await Zotero.File.getContentsAsync(folderRecordFile())) || {};
    } catch (e) {
      return {};
    }
  }

  // what a collection holds right now, the folder notes themselves left out
  function folderMembers(col, noteIDs) {
    const items = col.getChildItems(false, false).filter((i) => !noteIDs.has(i.id) && vis(i)).map((i) => i.key).sort();
    const subs = col.getChildCollections(false).filter((c) => !c.deleted).map((c) => c.key).sort();
    return { items, subs };
  }

  // "" when the note still fits, else why it may not
  function folderNoteState(rec, note, now) {
    if (!rec || rec.note !== note.key) return "";
    if (rec.hash !== textHash(folderNoteText(note))) return "";
    const old = new Set(rec.items || []);
    const cur = new Set(now.items);
    let changed = 0;
    for (const k of cur) if (!old.has(k)) changed++;
    for (const k of old) if (!cur.has(k)) changed++;
    if (changed && (!old.size || changed >= Math.max(5, Math.ceil(old.size * 0.3)))) {
      return `${changed} items added or removed since it was written`;
    }
    if ((rec.subs || []).join(" ") !== now.subs.join(" ")) return "subcollections changed since it was written";
    return "";
  }

  // "hide: Old stuff; Temp" lines in the guide keep those collections out of the map
  function hiddenCollections(guide) {
    const out = new Set();
    for (const line of String(guide || "").split("\n")) {
      const m = line.match(/^[\s>*-]*hide\s*[:：]\s*(.+)$/i);
      if (m) m[1].split(/[;；]/).map((x) => x.trim().toLowerCase()).filter(Boolean).forEach((x) => out.add(x));
    }
    return out;
  }

  // ids of the collections the user's guide hides (by path or key), their subcollections included
  async function hiddenCollectionIDs(libraryID) {
    const out = new Set();
    if (libraryID !== Zotero.Libraries.userLibraryID) return out;
    let hidden;
    try {
      const notes = await findGuideNotes();
      hidden = hiddenCollections(notes.length ? htmlToText(notes[0].getNote()) : "");
    } catch (e) {
      return out;
    }
    if (!hidden.size) return out;
    for (const c of Zotero.Collections.getByLibrary(libraryID, true)) {
      if (c.deleted) continue;
      for (let x = c, i = 0; x && i < 30; x = x.parentID ? Zotero.Collections.get(x.parentID) : null, i++) {
        if (hidden.has(collectionPath(x).toLowerCase()) || hidden.has(x.key.toLowerCase())) {
          out.add(c.id);
          break;
        }
      }
    }
    return out;
  }

  // ----- reading several papers in one call -----

  const STOP_WORDS = new Set(("a an and are as at be by can do does for from how in into is it its of on or " +
    "that the their this to was were what when where which with").split(" "));

  function queryTerms(query) {
    const out = [];
    for (const m of String(query || "").matchAll(/"([^"]+)"|(\S+)/g)) {
      const t = foldText(m[1] || m[2]).replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
      if (t && (m[1] || !STOP_WORDS.has(t)) && !out.includes(t)) out.push(t);
    }
    return out;
  }

  // The reference list is about 15 % of a paper and rarely what is asked for
  function splitReferences(text) {
    const re = /^[\s\d.]*(?:references?|bibliography|literature cited|参考文献)\s*:?\s*$/gim;
    let at = -1;
    for (const m of text.matchAll(re)) at = m.index;
    if (at < text.length * 0.4) return { body: text, cut: 0 };
    const tail = text.slice(at);
    // Reference entries are full of years. The list ends where three blocks in a row have almost
    // none: what follows (appendix, methods, supplement) is kept.
    const block = 1200;
    let end = 0;
    let quiet = 0;
    for (let k = 0; k < tail.length && quiet < 3; k += block) {
      const years = [...tail.slice(k, k + block).matchAll(/(?<!\d)(?:19|20)\d{2}(?!\d)/g)];
      if (years.length >= 3) {
        const eol = tail.indexOf("\n", k + years[years.length - 1].index);
        end = eol < 0 ? tail.length : eol;
        quiet = 0;
      } else {
        quiet++;
      }
    }
    if (!end) return { body: text, cut: 0 };
    return { body: text.slice(0, at) + tail.slice(end), cut: end };
  }

  // Best text of an item: Zotero's main attachment first; other files are only named
  async function mainText(item) {
    const list = item.isAttachment() ? [item] : item.isRegularItem() ? (await item.getBestAttachments()).filter(vis) : [];
    for (const att of list) {
      if (!att || att.deleted || !att.isFileAttachment()) continue;
      const text = await attachmentText(att, true);
      if (text && text.trim()) {
        return { att, text, others: list.filter((x) => x !== att && x.isFileAttachment()) };
      }
    }
    return { att: null, text: "", others: [] };
  }

  // Passages of about 700 characters; page numbers when the text has page breaks
  function passagesOf(text) {
    const pages = text.split("\f");
    const out = [];
    pages.forEach((page, i) => {
      const clean = page.replace(/(\p{Ll})[-\u00ad]\s*\n\s*(\p{Ll})/gu, "$1$2");
      let buf = "";
      const push = () => {
        const t = buf.replace(/\s+/g, " ").trim();
        if (t.length > 40) out.push({ page: pages.length > 1 ? i + 1 : null, text: t });
        buf = "";
      };
      for (const part of clean.split(/(?<=[.!?。！？；])\s+|\n\s*\n|(?<=[。！？；])/)) {
        if (buf && buf.length + part.length > 700) push();
        // a part without sentence ends (tables, lists) is cut at a fixed length
        for (let k = 0; k < part.length; k += 1400) {
          if (k) push();
          buf += " " + part.slice(k, k + 1400);
        }
      }
      push();
    });
    return out;
  }

  // Which of the words occur in a text. Short words only as whole words, so that "InP" does not match "input"
  function termMatcher(terms) {
    const tightTerms = terms.map((t) => t.replace(/[\s-]+/g, ""));
    const whole = terms.map((t) => (/^[a-z0-9]{1,3}$/.test(t) ? new RegExp(`(?<![a-z0-9])${t}(?![a-z0-9])`) : null));
    return (text) => {
      const plain = foldText(text);
      const tight = plain.replace(/[\s-]+/g, "");
      return terms.map((t, j) => (whole[j] ? whole[j].test(plain) : plain.includes(t) || tight.includes(tightTerms[j])));
    };
  }

  function sentencesOf(text) {
    return text.split(/(?<=[.!?])\s+(?=\p{Lu})|(?<=[。！？；])/u).map((x) => x.trim()).filter(Boolean);
  }

  function rankPassages(passages, terms, allowLoose) {
    const match = termMatcher(terms);
    const hits = passages.map((p, i) => {
      const has = match(p.text);
      return { ...p, i, has, n: has.filter(Boolean).length };
    });
    const weight = terms.map((_, j) => Math.log(1 + hits.length / (1 + hits.filter((h) => h.has[j]).length)) + 0.2);
    // Normally at least half of the words must occur in one passage. When the caller named the papers
    // and nothing reaches that, the passages with the most words are still better than nothing.
    let need = Math.ceil(terms.length / 2);
    let good = hits.filter((h) => h.n >= need);
    let loose = false;
    if (!good.length && allowLoose && need > 1) {
      const best = Math.max(0, ...hits.map((h) => h.n));
      if (best > 0) {
        need = best;
        good = hits.filter((h) => h.n >= need);
        loose = true;
      }
    }
    // Among passages with the same words, the one that has them in a single sentence says more than one
    // that has them scattered (titles, keyword lists, introductions), and a sentence with a figure in it
    // more than one without.
    for (const h of good) {
      let together = 0;
      let figure = false;
      for (const part of sentencesOf(h.text)) {
        const k = match(part).filter(Boolean).length;
        if (k > together || (k === together && k && !figure)) {
          figure = (k > together ? false : figure) || /(?<![\w.])\d+\.\d|(?<![\w.])\d{2,}(?![\d\]])/.test(part);
          together = k;
        }
      }
      h.score = h.has.reduce((sum, x, j) => sum + (x ? weight[j] : 0), 0) + h.n + together / terms.length + (figure ? 0.3 : 0);
    }
    good.sort((x, y) => y.score - x.score || x.i - y.i);
    return { good, loose, missing: terms.filter((_, j) => !hits.some((h) => h.has[j])) };
  }

  // Several queries (synonyms, another language) are ranked one by one and merged in turns, so that
  // the best passage of every query comes first.
  function rankGroups(passages, groups, allowLoose) {
    const ranked = groups.map((terms) => rankPassages(passages, terms, allowLoose));
    const seen = new Map();
    const good = [];
    for (let r = 0; ; r++) {
      let any = false;
      for (const g of ranked) {
        const p = g.good[r];
        if (!p) continue;
        any = true;
        const old = seen.get(p.i);
        if (old) old.score = Math.max(old.score, p.score);
        else {
          const x = { page: p.page, text: p.text, i: p.i, score: p.score };
          seen.set(p.i, x);
          good.push(x);
        }
      }
      if (!any) break;
    }
    const withHits = ranked.filter((g) => g.good.length);
    const all = [...new Set(groups.flat())];
    const missing = all.filter((t) => ranked.every((g, k) => !groups[k].includes(t) || g.missing.includes(t)));
    return {
      good,
      loose: withHits.length > 0 && withHits.every((g) => g.loose),
      missing,
      score: withHits.length ? Math.max(...withHits.map((g) => g.good[0].score)) + 0.5 * (withHits.length - 1) : 0,
    };
  }

  function clipAround(text, terms, width) {
    if (text.length <= width) return text;
    const low = text.toLowerCase();
    let at = -1;
    for (const t of terms) {
      const k = low.indexOf(t);
      if (k >= 0 && (at < 0 || k < at)) at = k;
    }
    const from = Math.max(0, Math.min(at < 0 ? 0 : at - Math.floor(width / 3), text.length - width));
    return (from ? "…" : "") + text.slice(from, from + width).trim() + (from + width < text.length ? "…" : "");
  }

  // The sentence of a passage that holds the words (two when the words are split between them)
  function pickSentences(text, terms, most = 2, width = 320) {
    const match = termMatcher(terms);
    const parts = sentencesOf(text);
    const scored = parts.map((t, i) => {
      const has = match(t);
      return { t, i, has, n: has.filter(Boolean).length };
    }).filter((x) => x.n);
    if (!scored.length) return clipAround(text, terms, width);
    const picked = [];
    const covered = new Set();
    for (let k = 0; k < most; k++) {
      let best = null;
      let gain = 0;
      for (const x of scored) {
        if (picked.includes(x)) continue;
        const g = x.has.filter((h, j) => h && !covered.has(j)).length + x.n * 0.01;
        if (g > gain) {
          gain = g;
          best = x;
        }
      }
      // a second sentence only when it brings a word the first one lacks
      if (!best || (k && gain < 1)) break;
      picked.push(best);
      best.has.forEach((h, j) => h && covered.add(j));
    }
    picked.sort((x, y) => x.i - y.i);
    return picked.map((x, k) => (k && x.i !== picked[k - 1].i + 1 ? "… " : "") + clipAround(x.t, terms, width)).join(" ");
  }

  const passageLine = (p, text) => `P${p.i + 1}${p.page ? ` (p. ${p.page})` : ""} ${text}`;

  // "ABCD2345:P11-P13" -> Map key -> [[11, 13], …]
  function parsePassageRefs(list) {
    const out = new Map();
    for (const raw of list || []) {
      const m = /^\s*([A-Za-z0-9]{8})\s*[: ]\s*P?(\d+)(?:\s*-\s*P?(\d+))?\s*$/.exec(String(raw));
      if (!m) throw new Error(`Cannot read "${raw}": write passages like "ABCD2345:P11-P13"`);
      const from = Number(m[2]);
      const to = Math.max(from, Number(m[3] || m[2]));
      if (from < 1 || to - from > 40) throw new Error(`"${raw}": at most 41 passages at a time, counted from P1`);
      const key = m[1].toUpperCase();
      out.set(key, [...(out.get(key) || []), [from, to]]);
    }
    return out;
  }

  // docs: [{ key, head, text, note(extra), abstract }]. Returns the lines of the answer.
  function screenDocs(docs, groups, o) {
    const out = [];
    const all = [...new Set(groups.flat())];
    const sentences = o.detail !== "passages";
    const nothing = [];
    const hits = [];
    for (const d of docs) {
      const r = rankGroups(passagesOf(d.text), groups, o.allowLoose);
      if (r.good.length) hits.push({ d, ...r });
      else nothing.push(d);
    }
    hits.sort((x, y) => y.score - x.score);
    for (const h of hits) {
      h.pick = [];
      for (const p of h.good) p.show = sentences ? pickSentences(p.text, all) : p.text;
    }
    // first the best passage of every paper, then the second best, … until the limit is reached
    let used = hits.reduce((n, h) => n + h.d.head.length + 60, 0);
    fill: for (let round = 0; round < o.per; round++) {
      for (const h of hits) {
        const p = h.good[round];
        if (!p) continue;
        if (used + p.show.length + 16 > o.max) break fill;
        h.pick.push(p);
        used += p.show.length + 16;
      }
    }
    const shown = hits.filter((h) => h.pick.length);
    const unshown = hits.filter((h) => !h.pick.length).map((h) => h.d.key);
    for (const h of shown) {
      out.push(h.d.head);
      out.push(h.d.note(`${h.pick.length} of ${h.good.length} matching passages` +
        (h.loose ? "; no passage has most of the words together, so these have the most" : "") +
        (h.missing.length ? `; not in this text: ${h.missing.join(", ")}` : "")));
      h.pick.sort((x, y) => x.i - y.i);
      for (const p of h.pick) out.push(passageLine(p, p.show));
      out.push("");
    }
    if (unshown.length) out.push(`Matched, but left out by max_chars: ${unshown.join(" ")}`);
    // Papers the caller named but where the words do not occur: say what the paper is about, so that
    // other words can be tried, instead of nothing
    const overview = o.allowLoose ? nothing.slice(0, 10) : [];
    for (const d of overview) {
      const ps = passagesOf(d.text);
      const from = Math.floor(ps.length * 0.6);
      const k = ps.findLastIndex((p, i) => i >= from && /\b(conclusions?|in summary|summary|concluding)\b|结论|总结/i.test(p.text));
      const bits = [];
      if (d.abstract) bits.push("Abstract: " + clipAround(d.abstract.replace(/\s+/g, " "), [], 400));
      if (k >= 0) bits.push(passageLine({ i: k, page: ps[k].page }, clipAround(ps[k].text, ["conclusion", "summary", "结论"], 400)));
      if (!bits.length || used + bits.join("").length > o.max) continue;
      used += bits.join("").length + d.head.length;
      out.push(d.head, d.note(`none of the words occur in ${ps.length} passages; overview instead`), ...bits, "");
      d.overview = true;
    }
    const silent = nothing.filter((d) => !d.overview).map((d) => d.key);
    if (silent.length) {
      out.push(`No matching passage: ${silent.join(" ")}` +
        (groups.some((g) => g.length > 3) ? " (try 2–3 words that occur together, and synonyms as further queries)" : ""));
    }
    out.unshift(
      `${sentences ? "Sentences" : "Passages"} for: ${groups.map((g) => g.join(" | ")).join("  +  ")} ` +
        `(${shown.length} of ${docs.length} papers, best match first)` +
        (sentences && shown.length
          ? `. Each line: passage number, page, the sentences that hold the words. Read around one with passages ` +
            `["${shown[0].d.key}:P${Math.max(1, shown[0].pick[0].i)}-P${shown[0].pick[0].i + 2}"].`
          : ""),
      "");
    return out;
  }

  function expandDocs(docs, refs, max) {
    const out = [];
    let used = 0;
    let cut = false;
    for (const d of docs) {
      const ps = passagesOf(d.text);
      const want = new Set();
      for (const [from, to] of refs.get(d.key) || []) for (let n = from; n <= Math.min(to, ps.length); n++) want.add(n - 1);
      out.push(d.head, d.note(`${want.size} of ${ps.length} passages`));
      for (const i of [...want].sort((x, y) => x - y)) {
        if (used + ps[i].text.length > max) {
          cut = true;
          break;
        }
        used += ps[i].text.length + 12;
        out.push(passageLine({ i, page: ps[i].page }, ps[i].text));
      }
      out.push("");
    }
    if (cut) out.push("Stopped at max_chars; ask for fewer passages or raise it.");
    return out;
  }

  // Share a character budget: short texts are given whole, long ones share the rest equally
  function shareBudget(lengths, total) {
    const share = new Array(lengths.length).fill(0);
    let left = total;
    const order = lengths.map((n, i) => [n, i]).sort((x, y) => x[0] - y[0]);
    order.forEach(([n, i], k) => {
      share[i] = Math.min(n, Math.floor(left / (order.length - k)));
      left -= share[i];
    });
    return share;
  }

  // ----- no-agent: items the user keeps away from agents -----

  const HIDE_TAG = "no-agent";
  let hid = new Set(); // ids of tagged items and of their attachments, notes and annotations
  const vis = (i) => !!i && !hid.has(i.id);

  async function refreshHidden() {
    const tagged = "(SELECT itemID FROM itemTags JOIN tags USING (tagID) WHERE name=? COLLATE NOCASE)";
    const kids = `(SELECT itemID FROM itemAttachments WHERE parentItemID IN ${tagged} ` +
      `UNION SELECT itemID FROM itemNotes WHERE parentItemID IN ${tagged})`;
    const ids = await Zotero.DB.columnQueryAsync(
      `SELECT itemID FROM ${tagged} UNION SELECT itemID FROM ${kids} ` +
      `UNION SELECT itemID FROM itemAnnotations WHERE parentItemID IN ${tagged} OR parentItemID IN ${kids}`,
      new Array(6).fill(HIDE_TAG)
    );
    hid = new Set(ids);
  }

  function chromeUtils() {
    return typeof ChromeUtils !== "undefined" ? ChromeUtils : Zotero.getMainWindow().ChromeUtils;
  }

  // ----- query snapshot: SQL never runs on Zotero's own database -----

  const SNAP = Zotero.ClaudeBridgeSnapshot;
  let snap = null; // { conn, path, built }
  let snapDirty = true;
  let snapObserver = null;
  let snapQueue = Promise.resolve();

  function snapPath() {
    return pu().join(Zotero.getTempDirectory().path, "claude-bridge-query.sqlite");
  }

  async function closeSnapshot() {
    const old = snap;
    snap = null;
    if (old) {
      try {
        await old.conn.close();
      } catch (e) { /* ignore */ }
    }
    await io().remove(snapPath(), { ignoreAbsent: true });
  }

  // Attachment itemIDs whose file is on this computer. Reads only: file names from the database,
  // then one existence check per file. Stored files live in storage/<key>/<filename>.
  async function localAttachmentIDs(libraryID) {
    const rows = (await Zotero.DB.queryAsync(
      "SELECT A.itemID AS id, I.key AS key, A.linkMode AS mode, A.path AS path FROM itemAttachments A " +
      "JOIN items I USING (itemID) WHERE I.libraryID=? AND A.linkMode IN (0, 1, 2)", [libraryID])) || [];
    const have = new Set();
    const storage = pu().join(Zotero.DataDirectory.dir, "storage");
    const check = async (r) => {
      try {
        let file = null;
        const path = String(r.path || "");
        if (r.mode === 2) {
          const att = Zotero.Items.get(r.id);
          file = att ? att.getFilePath() : null;
        } else if (path.startsWith("storage:") && path.length > 8) {
          file = pu().join(storage, r.key, path.slice(8));
        }
        if (file && (await io().exists(file))) have.add(r.id);
      } catch (e) { /* counted as not here */ }
    };
    for (let i = 0; i < rows.length; i += 64) await Promise.all(rows.slice(i, i + 64).map(check));
    return have;
  }

  // The same states as the query copy, for one attachment item
  async function attachmentFileState(att) {
    if (!att.isAttachment()) return undefined;
    const mode = att.attachmentLinkMode;
    let hasLocal = false;
    if (mode !== 3) {
      try { hasLocal = !!(await att.fileExists()); } catch (e) { hasLocal = false; }
    }
    return SNAP.fileState(mode, hasLocal, att.attachmentSyncState,
      att.attachmentSyncedHash, att.attachmentSyncedModificationTime);
  }

  async function snapshotConn() {
    if (!snapObserver) {
      snapObserver = Zotero.Notifier.registerObserver(
        { notify: () => { snapDirty = true; } },
        ["item", "collection", "collection-item", "item-tag", "tag", "trash"], "claudeBridgeSnapshot");
    }
    if (snap && !snapDirty && Date.now() - snap.built < 600000) return snap.conn;
    await closeSnapshot();
    snapDirty = false;
    const data = await SNAP.build(
      async (sql, params) => (await Zotero.DB.queryAsync(sql, params || [])) || [],
      Zotero.Libraries.userLibraryID, hid, htmlToText,
      await localAttachmentIDs(Zotero.Libraries.userLibraryID));
    const Sqlite = Zotero.DB.Sqlite ||
      chromeUtils().importESModule("resource://gre/modules/Sqlite.sys.mjs").Sqlite;
    const conn = await Sqlite.openConnection({ path: snapPath() });
    try {
      await conn.execute("PRAGMA journal_mode=OFF");
      await conn.execute("PRAGMA synchronous=OFF");
      await conn.executeTransaction(async () => {
        for (const [name, columns] of SNAP.SCHEMA) {
          await conn.execute(`CREATE TABLE ${name} (${columns})`);
          const n = columns.split(",").length;
          const rows = data[name];
          const per = Math.floor(900 / n);
          const one = "(" + new Array(n).fill("?").join(",") + ")";
          for (let i = 0; i < rows.length; i += per) {
            const chunk = rows.slice(i, i + per);
            await conn.execute(`INSERT OR IGNORE INTO ${name} VALUES ` + new Array(chunk.length).fill(one).join(","),
              [].concat(...chunk));
          }
        }
        for (const sql of SNAP.INDEXES) await conn.execute(sql);
      });
    } catch (e) {
      await conn.close();
      throw e;
    }
    snap = { conn, built: Date.now() };
    return conn;
  }

  // Runs one SELECT on the snapshot. CREATE VIEW accepts nothing but a SELECT, so SQLite itself
  // refuses anything that writes; and the snapshot is a separate database in any case.
  function runQuery(sql, limit) {
    const job = snapQueue.then(async () => {
      sql = SNAP.checkSQL(sql);
      const conn = await snapshotConn();
      await conn.execute("DROP VIEW IF EXISTS temp.q_");
      let timer;
      let stopped = false;
      // Mozilla's wrapper refuses any LIKE without bound parameters (a lint for its own code);
      // the layer below it runs the statement as written
      const raw = conn._connectionData && conn._connectionData.execute
        ? (q) => conn._connectionData.execute(q) : (q) => conn.execute(q);
      try {
        await raw("CREATE TEMP VIEW q_ AS " + sql + "\n");
        const columns = (await conn.execute("SELECT name FROM pragma_table_info('q_')"))
          .map((r) => r.getResultByIndex(0));
        timer = setTimeoutCompat(() => {
          stopped = true;
          conn.interrupt();
        }, 20000);
        const got = await conn.execute(`SELECT * FROM temp.q_ LIMIT ${limit + 1}`);
        if (stopped) throw new Error("interrupted");
        const rows = got.slice(0, limit).map((r) => columns.map((_, i) => r.getResultByIndex(i)));
        return { columns, rows, more: got.length > limit };
      } catch (e) {
        const m = String(e && e.message || e);
        throw new Error(stopped || /interrupt/i.test(m) ? "Query stopped after 20 s. Narrow it down."
          : "SQL error: " + m.replace("Error(s) encountered during statement execution: ", ""));
      } finally {
        clearTimeoutCompat(timer);
        await conn.execute("DROP VIEW IF EXISTS temp.q_").catch(() => {});
      }
    });
    snapQueue = job.catch(() => {});
    return job;
  }

  // ----- batch changes: plan first, then apply, with a journal for undo -----

  const PREF_BATCH = "extensions.zotero-claude-bridge.batch";
  const plans = new Map();
  let lastBackup = 0;

  const normTitle = (t) => String(t || "").replace(/<[^>]+>/g, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  const doiOf = (i) => field(i, "DOI").trim().toLowerCase();

  // Why these items must not be merged automatically, or "" if they may
  function mergeProblem(keep, others) {
    for (const o of others) {
      if (o.id === keep.id) return "the same item twice";
      if (o.libraryID !== keep.libraryID) return "different libraries";
      if (!keep.isRegularItem() || !o.isRegularItem()) return "only regular items can be merged";
      if (o.itemTypeID !== keep.itemTypeID) return `different item types (${keep.itemType} / ${o.itemType})`;
      if (normTitle(field(o, "title")) !== normTitle(field(keep, "title"))) return "titles differ";
      if (normTitle(field(keep, "title")).length < 12) return "title too short to be sure";
      if (doiOf(o) && doiOf(keep) && doiOf(o) !== doiOf(keep)) return "DOIs differ";
    }
    return "";
  }

  function journalDir() {
    return pu().join(Zotero.DataDirectory.dir, "claude-bridge-journal");
  }

  function batchOn() {
    if (Zotero.Prefs.get(PREF_BATCH, true) === false) {
      throw new Error("Batch changes are turned off (" + PREF_BATCH + " = false in Zotero's Config Editor).");
    }
  }

  async function keysOf(op, warnings) {
    let keys = [].concat(op.keys || []);
    if (op.select) {
      const r = await runQuery(op.select, 5000);
      const col = Math.max(0, r.columns.indexOf("key"));
      keys = keys.concat(r.rows.map((x) => x[col]));
      if (r.more) warnings.push(`${op.op}: select returned more than 5000 rows; only the first 5000 are used`);
    }
    return [...new Set(keys.map((k) => String(k || "").trim()).filter(Boolean))];
  }

  async function makePlan(a) {
    const libraryID = Zotero.Libraries.userLibraryID;
    const ops = a.operations || [];
    if (!ops.length) throw new Error("operations is empty");
    const actions = [];
    const warnings = [];
    const summary = [];
    const itemOf = (key) => {
      const i = Zotero.Items.getByLibraryAndKey(libraryID, key);
      return i && !i.deleted && vis(i) ? i : null;
    };
    const label = (i) => `${i.key} ${(field(i, "title") || (i.isNote() ? i.getNoteTitle() : "")).slice(0, 50)}`;
    for (const op of ops) {
      const before = actions.length;
      const line = { op: op.op };
      const sample = [];
      let missing = 0;
      let same = 0;
      if (op.op === "add_tags" || op.op === "remove_tags") {
        const tags = [].concat(op.tags || []).map((t) => String(t).trim()).filter(Boolean);
        if (!tags.length) throw new Error(op.op + ": tags is empty");
        const keys = await keysOf(op, warnings);
        line.items = keys.length;
        for (const key of keys) {
          const i = itemOf(key);
          if (!i) { missing++; continue; }
          for (const tag of tags) {
            const has = i.hasTag(tag);
            if (op.op === "add_tags" ? has : !has) { same++; continue; }
            actions.push(op.op === "add_tags" ? { k: "tag+", key, tag } : { k: "tag-", key, tag, type: i.getTagType(tag) });
            if (sample.length < 3) sample.push(`${label(i)} ${op.op === "add_tags" ? "+" : "−"} ${tag}`);
          }
        }
      } else if (op.op === "add_to_collection" || op.op === "remove_from_collection") {
        const add = op.op === "add_to_collection";
        let col = null;
        try {
          col = await resolveCollection(libraryID, op.collection, false);
        } catch (e) {
          if (!add || /ambiguous/.test(e.message)) throw e;
          line.createsCollection = String(op.collection);
        }
        const keys = await keysOf(op, warnings);
        line.items = keys.length;
        line.collection = col ? collectionPath(col) : String(op.collection);
        for (const key of keys) {
          const i = itemOf(key);
          if (!i || !i.isTopLevelItem()) { missing++; continue; }
          const inIt = col ? i.inCollection(col.id) : false;
          if (add ? inIt : !inIt) { same++; continue; }
          actions.push(add ? { k: "col+", key, ckey: col && col.key, path: col ? null : String(op.collection) }
            : { k: "col-", key, ckey: col.key });
          if (sample.length < 3) sample.push(label(i));
        }
      } else if (op.op === "set_fields") {
        const list = op.items || [];
        line.items = list.length;
        for (const x of list) {
          const i = itemOf(String(x.key || "").trim());
          if (!i || i.isNote()) { missing++; continue; }
          for (const [name, value] of Object.entries(x.fields || {})) {
            let fid = Zotero.ItemFields.getID(name);
            if (fid && !Zotero.ItemFields.isValidForType(fid, i.itemTypeID)) {
              fid = Zotero.ItemFields.getFieldIDFromTypeAndBase(i.itemTypeID, fid) || null;
            }
            if (!fid || name === "itemType") {
              warnings.push(`${i.key}: field "${name}" does not exist for ${i.itemType}`);
              continue;
            }
            const old = String(i.getField(fid) || "");
            const val = String(value == null ? "" : value);
            if (old === val) { same++; continue; }
            actions.push({ k: "field", key: i.key, fid, name, old, val });
            if (sample.length < 3) sample.push(`${i.key} ${name}: "${old.slice(0, 40)}" → "${val.slice(0, 40)}"`);
          }
        }
      } else if (op.op === "merge") {
        const sets = op.sets || [];
        line.sets = sets.length;
        const used = new Set(actions.filter((x) => x.k === "merge").flatMap((x) => [x.keep, ...x.others]));
        for (const set of sets) {
          const ks = [...new Set([].concat(set).map((k) => String(k).trim()))];
          const its = ks.map(itemOf);
          if (ks.length < 2 || its.some((i) => !i)) { missing++; continue; }
          if (ks.some((k) => used.has(k))) {
            warnings.push(`merge ${ks.join(" ")}: an item is in two sets; skipped`);
            continue;
          }
          const why = mergeProblem(its[0], its.slice(1));
          if (why) {
            warnings.push(`merge ${ks.join(" ")}: not merged, ${why}`);
            continue;
          }
          ks.forEach((k) => used.add(k));
          actions.push({ k: "merge", keep: ks[0], others: ks.slice(1) });
          if (sample.length < 3) sample.push(`${label(its[0])} ← ${ks.slice(1).join(" ")}`);
        }
      } else if (op.op === "set_aside") {
        // A duplicate copy is put away without losing anything: the kept item joins the copy's
        // collections, takes over the copy's attachments and notes, and the copy goes to one collection.
        const pairs = op.pairs || (op.copy || op.keep ? [{ copy: op.copy, keep: op.keep }] : []);
        if (!pairs.length) throw new Error('set_aside: give "pairs":[{"copy":…,"keep":…},…] and "to"');
        if (!op.to) throw new Error('set_aside: "to" names the collection the copies go to (key or path)');
        const target = await resolveCollection(libraryID, op.to, false);
        const hiddenIDs = await hiddenCollectionIDs(libraryID);
        line.pairs = pairs.length;
        line.collection = collectionPath(target);
        const moved = new Set(actions.filter((x) => x.k === "child").map((x) => x.key));
        const has = (k, key, ckey) => actions.some((x) => x.k === k && x.key === key && x.ckey === ckey);
        for (const m of pairs) {
          const copy = itemOf(String(m.copy || "").trim());
          const keep = itemOf(String(m.keep || "").trim());
          if (!copy || !keep) { missing++; continue; }
          if (copy.id === keep.id || !copy.isRegularItem() || !keep.isRegularItem()) {
            warnings.push(`set_aside ${m.copy} / ${m.keep}: both must be different regular items; skipped`);
            continue;
          }
          const have = new Set();
          for (const id of keep.getAttachments()) {
            const t = Zotero.Items.get(id);
            if (!t || t.deleted || !t.isFileAttachment()) continue;
            try {
              const h = await t.attachmentHash;
              if (h) have.add(h);
            } catch (e) { /* no file here */ }
          }
          for (const id of [...copy.getAttachments(), ...copy.getNotes()]) {
            const c = Zotero.Items.get(id);
            if (!c || c.deleted || !vis(c) || moved.has(c.key)) continue;
            if (c.isAttachment() && c.isFileAttachment()) {
              let h = null;
              try { h = await c.attachmentHash; } catch (e) { /* no file here */ }
              if (h && have.has(h)) { same++; continue; }
            }
            moved.add(c.key);
            actions.push({ k: "child", key: c.key, from: copy.key, to: keep.key });
          }
          for (const cid of copy.getCollections()) {
            const col = Zotero.Collections.get(cid);
            if (!col || col.deleted) continue;
            if (col.id !== target.id && !hiddenIDs.has(col.id) && !keep.inCollection(col.id) && !has("col+", keep.key, col.key)) {
              actions.push({ k: "col+", key: keep.key, ckey: col.key, path: null });
            }
            if (col.id !== target.id) actions.push({ k: "col-", key: copy.key, ckey: col.key });
          }
          if (!copy.inCollection(target.id)) actions.push({ k: "col+", key: copy.key, ckey: target.key, path: null });
          if (sample.length < 3) sample.push(`${label(copy)} → ${line.collection}; kept: ${keep.key}`);
        }
      } else if (op.op === "move_children") {
        const moves = op.moves || (op.from || op.to ? [{ from: op.from, to: op.to }] : []);
        if (!moves.length) throw new Error('move_children: give "from" and "to", or "moves":[{"from":…,"to":…}]');
        const what = [].concat(op.what || ["attachments", "notes"]);
        if (what.some((w) => w !== "attachments" && w !== "notes")) {
          throw new Error('move_children: "what" may hold "attachments" and "notes"');
        }
        line.pairs = moves.length;
        const planned = new Set(actions.filter((x) => x.k === "child").map((x) => x.key));
        for (const m of moves) {
          const from = itemOf(String(m.from || "").trim());
          const to = itemOf(String(m.to || "").trim());
          if (!from || !to) { missing++; continue; }
          if (from.id === to.id || !from.isRegularItem() || !to.isRegularItem()) {
            warnings.push(`move_children ${m.from} → ${m.to}: both must be different regular items; skipped`);
            continue;
          }
          const live = (ids) => ids.map((id) => Zotero.Items.get(id)).filter((c) => c && !c.deleted && vis(c));
          // files already on the target, by content
          const have = new Set();
          if (what.includes("attachments")) {
            for (const t of live(to.getAttachments())) {
              try {
                const h = t.isFileAttachment() ? await t.attachmentHash : null;
                if (h) have.add(h);
              } catch (e) { /* no file here */ }
            }
          }
          const children = [];
          if (what.includes("attachments")) children.push(...live(from.getAttachments()));
          if (what.includes("notes")) children.push(...live(from.getNotes()));
          for (const c of children) {
            if (planned.has(c.key)) continue;
            if (c.isAttachment() && c.isFileAttachment()) {
              let h = null;
              try { h = await c.attachmentHash; } catch (e) { /* no file here */ }
              if (h && have.has(h)) {
                same++;
                warnings.push(`${c.key} stays on ${from.key}: the same file is already attached to ${to.key}`);
                continue;
              }
            }
            planned.add(c.key);
            actions.push({ k: "child", key: c.key, from: from.key, to: to.key });
            if (sample.length < 3) {
              sample.push(`${c.key} ${c.isNote() ? "note" : c.attachmentContentType || "attachment"} ` +
                `"${(c.isNote() ? c.getNoteTitle() : c.getField("title")).slice(0, 40)}": ${from.key} → ${to.key}`);
            }
          }
        }
      } else {
        throw new Error(`Unknown op "${op.op}". Use add_tags, remove_tags, add_to_collection, ` +
          "remove_from_collection, set_fields, move_children, set_aside or merge.");
      }
      line.changes = actions.length - before;
      if (same) line.alreadySo = same;
      if (missing) line.notFound = missing;
      line.sample = sample;
      summary.push(line);
    }
    if (actions.length > 5000) throw new Error(`${actions.length} changes in one plan; the limit is 5000. Split it.`);
    const level = actions.some((x) => x.k !== "tag+" && x.k !== "col+") ? "change" : "add";
    return { actions, summary, warnings, level, libraryID };
  }

  // checkpoint(done) is called whenever what was done so far is safely in the database
  async function applyPlan(plan, checkpoint) {
    const libraryID = plan.libraryID;
    const done = [];
    const skipped = [];
    const get = (key) => {
      const i = Zotero.Items.getByLibraryAndKey(libraryID, key);
      return i && !i.deleted && vis(i) ? i : null;
    };
    // collections that have to be created
    const made = new Map();
    for (const x of plan.actions) {
      if (x.k === "col+" && !x.ckey) {
        if (!made.has(x.path)) made.set(x.path, (await resolveCollection(libraryID, x.path, true)).key);
        x.ckey = made.get(x.path);
      }
    }
    const merges = plan.actions.filter((x) => x.k === "merge");
    const notes = [];
    if (plan.level === "change" && Date.now() - lastBackup > 600000) {
      let ok = false;
      try {
        ok = await Zotero.DB.backUpDatabase({ suffix: "claude-bridge", force: true });
      } catch (e) {
        Zotero.logError(e);
      }
      if (ok) {
        lastBackup = Date.now();
        notes.push("Database backed up first: zotero.sqlite.claude-bridge.bak in the Zotero data folder.");
      } else if (merges.length) {
        throw new Error("The database backup did not succeed, so nothing was changed (merging needs a backup).");
      } else {
        notes.push("No database backup could be made; the changes can still be undone with batch_undo.");
      }
    }

    const byItem = new Map();
    for (const x of plan.actions) {
      if (x.k === "merge") continue;
      if (!byItem.has(x.key)) byItem.set(x.key, []);
      byItem.get(x.key).push(x);
    }
    try {
     await Zotero.DB.executeTransaction(async () => {
      if (Zotero.UndoHistory && Zotero.UndoHistory.stageAction) {
        try {
          Zotero.UndoHistory.stageAction("undo-action-edit-metadata", { count: byItem.size });
        } catch (e) { /* undo in Zotero's Edit menu is a bonus */ }
      }
      for (const [key, list] of byItem) {
        const i = get(key);
        if (!i) {
          skipped.push(`${key}: no longer there`);
          continue;
        }
        let touched = false;
        for (const x of list) {
          if (x.k === "tag+") {
            if (i.hasTag(x.tag)) continue;
            i.addTag(x.tag, 0);
          } else if (x.k === "tag-") {
            if (!i.hasTag(x.tag)) continue;
            i.removeTag(x.tag);
          } else if (x.k === "col+" || x.k === "col-") {
            const col = Zotero.Collections.getByLibraryAndKey(libraryID, x.ckey);
            if (!col || col.deleted) {
              skipped.push(`${key}: collection ${x.ckey} is gone`);
              continue;
            }
            if (x.k === "col+") {
              if (i.inCollection(col.id)) continue;
              i.addToCollection(col.id);
            } else {
              if (!i.inCollection(col.id)) continue;
              i.removeFromCollection(col.id);
            }
          } else if (x.k === "field") {
            if (String(i.getField(x.fid) || "") !== x.old) {
              skipped.push(`${key}: ${x.name} changed since the plan was made`);
              continue;
            }
            i.setField(x.fid, x.val);
          } else if (x.k === "child") {
            // an attachment or note goes to another parent; its file stays in storage/<its own key>
            const from = get(x.from);
            const to = get(x.to);
            if (!from || !to || !to.isRegularItem()) {
              skipped.push(`${key}: ${!to ? x.to : x.from} is no longer there`);
              continue;
            }
            if (i.parentItemID !== from.id) {
              skipped.push(`${key}: no longer under ${x.from}`);
              continue;
            }
            i.parentID = to.id;
          }
          touched = true;
          done.push(x);
        }
        if (touched) await i.save();
      }
     });
    } catch (e) {
      done.length = 0; // the transaction was rolled back: nothing of it happened
      throw e;
    }
    if (checkpoint) await checkpoint(done);

    let merged = 0;
    if (merges.length) {
      let mergeItems;
      try {
        mergeItems = chromeUtils().importESModule("chrome://zotero/content/mergeItems.mjs").mergeItems;
      } catch (e) {
        mergeItems = (m, o) => Zotero.Items.merge(m, o);
      }
      for (const x of merges) {
        const keep = get(x.keep);
        const others = x.others.map(get);
        const why = !keep || others.some((o) => !o) ? "an item is no longer there" : mergeProblem(keep, others);
        if (why) {
          skipped.push(`merge ${x.keep}: ${why}`);
          continue;
        }
        // fields the kept item lacks are taken from the copies before they go to the trash
        const filled = [];
        for (const fid of Zotero.ItemFields.getItemTypeFields(keep.itemTypeID)) {
          if (keep.getField(fid)) continue;
          const from = others.find((o) => o.getField(fid));
          if (!from) continue;
          keep.setField(fid, from.getField(fid));
          filled.push(Zotero.ItemFields.getName(fid));
        }
        if (filled.length) await keep.saveTx();
        await mergeItems(keep, others);
        merged++;
        done.push({ ...x, filled });
        if (checkpoint) await checkpoint(done);
      }
    }
    return { done, skipped, merged, notes };
  }

  async function undoJournal(journal) {
    const libraryID = journal.libraryID;
    let undone = 0;
    const kept = [];
    // a journal whose run never reported back (Zotero quit in between) lists what was planned;
    // each step below is undone only if the library is in the state that step would have left
    const steps = journal.state === "applying" && !(journal.done || []).length ? journal.planned || [] : journal.done || [];
    await Zotero.DB.executeTransaction(async () => {
      const byItem = new Map();
      for (const x of steps) {
        if (x.k === "merge") continue;
        if (!byItem.has(x.key)) byItem.set(x.key, []);
        byItem.get(x.key).push(x);
      }
      for (const [key, list] of byItem) {
        const i = Zotero.Items.getByLibraryAndKey(libraryID, key);
        if (!i || i.deleted) {
          kept.push(`${key}: no longer there`);
          continue;
        }
        let touched = false;
        for (const x of list.reverse()) {
          const col = x.ckey ? Zotero.Collections.getByLibraryAndKey(libraryID, x.ckey) : null;
          if (x.k === "tag+" && i.hasTag(x.tag)) i.removeTag(x.tag);
          else if (x.k === "tag-" && !i.hasTag(x.tag)) i.addTag(x.tag, x.type || 0);
          else if (x.k === "col+" && col && i.inCollection(col.id)) i.removeFromCollection(col.id);
          else if (x.k === "col-" && col && !col.deleted && !i.inCollection(col.id)) i.addToCollection(col.id);
          else if (x.k === "field" && String(i.getField(x.fid) || "") === x.val) i.setField(x.fid, x.old);
          else if (x.k === "child") {
            const from = Zotero.Items.getByLibraryAndKey(libraryID, x.from);
            const to = Zotero.Items.getByLibraryAndKey(libraryID, x.to);
            if (!from || from.deleted || !to || i.parentItemID !== to.id) {
              kept.push(`${key}: ${!from || from.deleted ? x.from + " is no longer there" : "moved again afterwards"}; left as it is`);
              continue;
            }
            i.parentID = from.id;
          } else {
            if (x.k === "field") kept.push(`${key}: ${x.name} was changed again afterwards; left as it is`);
            continue;
          }
          touched = true;
          undone++;
        }
        if (touched) await i.save();
      }
    });
    return { undone, kept };
  }

  function homeDir() {
    const svc = typeof Services !== "undefined" ? Services : Zotero.getMainWindow().Services;
    return svc.dirsvc.get("Home", Components.interfaces.nsIFile).path;
  }

  // Paths given by clients. On Windows they arrive with either slash and with the drive letter in
  // either case ("c:/Users/..."), and the file system ignores case: compare accordingly.
  function pathKit(home) {
    const win = /^[A-Za-z]:\\/.test(home) || home.startsWith("\\\\");
    const norm = (raw) => {
      let s = String(raw || "").trim();
      if (win) {
        s = s.replace(/\//g, "\\");
        if (/^[a-z]:/.test(s)) s = s[0].toUpperCase() + s.slice(1);
      }
      return s;
    };
    const abs = (s) => (win ? /^[A-Za-z]:\\/.test(s) || s.startsWith("\\\\") : s.startsWith("/"));
    const fold = (s) => (win ? s.toLowerCase() : s);
    const sep = win ? "\\" : "/";
    const h = home.replace(/[\\/]+$/, "");
    const inside = (s) => fold(s) === fold(h) || fold(s).startsWith(fold(h) + sep);
    const rel = (s) => s.slice(h.length + 1).split(/[\\/]/); // parts below the home folder
    return { win, norm, abs, inside, rel, home: h };
  }

  async function fileInfo(path) {
    const st = await io().stat(path);
    return { size: st.size, type: st.type };
  }

  async function md5(path) {
    return Zotero.Utilities.Internal.md5Async(Zotero.File.pathToFile(path));
  }

  function hasFileAttachment(item) {
    return item.getAttachments().some((id) => {
      const a = Zotero.Items.get(id);
      return a && !a.deleted && a.isFileAttachment() &&
        ["application/pdf", "application/epub+zip"].includes(a.attachmentContentType);
    });
  }

  async function tryAttachPDF(item) {
    if (hasFileAttachment(item)) return "already has a file";
    try {
      const att = await waitAtMost(Zotero.Attachments.addAvailableFile(item), STEP_WAIT_MS);
      if (att === TIMED_OUT) {
        return hasFileAttachment(item) ? "attached a file"
          : `file search not finished after ${STEP_WAIT_MS / 1000} s; it may still arrive, check with get_item or run find_pdf later`;
      }
      return att ? "attached open-access file" : "no open-access file found";
    } catch (e) {
      return "file lookup failed: " + e.message;
    }
  }

  function setFields(item, fields) {
    const skipped = [];
    for (const [name, value] of Object.entries(fields || {})) {
      if (value === undefined || value === null || name === "itemType") continue;
      let fieldID = Zotero.ItemFields.getID(name);
      if (fieldID && !Zotero.ItemFields.isValidForType(fieldID, item.itemTypeID)) {
        // e.g. publicationTitle -> bookTitle / proceedingsTitle mapping via base field
        fieldID = Zotero.ItemFields.getFieldIDFromTypeAndBase(item.itemTypeID, fieldID) || null;
      }
      if (!fieldID) {
        skipped.push(name);
        continue;
      }
      item.setField(fieldID, String(value));
    }
    return skipped;
  }

  function parseCreators(item, creators) {
    if (!creators) return;
    const primary = Zotero.CreatorTypes.getPrimaryIDForType(item.itemTypeID);
    const list = [].concat(creators).map((c) => {
      let data;
      if (typeof c === "string") {
        const s = c.trim();
        if (s.includes(",")) {
          const [last, ...rest] = s.split(",");
          data = { lastName: last.trim(), firstName: rest.join(",").trim() };
        } else {
          const parts = s.split(/\s+/);
          data = parts.length > 1
            ? { lastName: parts.pop(), firstName: parts.join(" ") }
            : { lastName: s, firstName: "", fieldMode: 1 };
        }
      } else if (c.name) {
        data = { lastName: c.name, firstName: "", fieldMode: 1 };
      } else {
        data = { lastName: c.lastName || "", firstName: c.firstName || "" };
      }
      let typeID = c && c.creatorType ? Zotero.CreatorTypes.getID(c.creatorType) : null;
      if (!typeID || !Zotero.CreatorTypes.isValidForItemType(typeID, item.itemTypeID)) typeID = primary;
      data.creatorTypeID = typeID;
      return data;
    });
    item.setCreators(list);
  }

  function exportWithTranslator(items, translatorID) {
    return new Promise((resolve, reject) => {
      const tr = new Zotero.Translate.Export();
      tr.setItems(items.slice()); // the translator empties the array it is given
      tr.setTranslator(translatorID);
      tr.setHandler("done", (obj, worked) => {
        if (worked) resolve(obj.string);
        else reject(new Error("Export failed"));
      });
      tr.translate();
    });
  }

  // ----- BibTeX helpers -----
  const BIB_TRANSLATORS = {
    bibtex: "9cb70025-a888-4a29-a210-93ec52da40d4",
    biblatex: "b6e39b57-8942-4d11-8259-342c46ce395f",
    ris: "32d59d2d-b65a-4da4-b0a3-bdd3cfb979e7",
  };

  // Take whole fields (abstract, file ...) out of BibTeX text; values are brace-balanced.
  function stripBibFields(text, names) {
    const re = new RegExp("\\n\\s*(?:" + names.join("|") + ")\\s*=\\s*\\{", "gi");
    let out = "", pos = 0, m;
    while ((m = re.exec(text))) {
      let i = re.lastIndex, depth = 1;
      while (i < text.length && depth) {
        const ch = text[i];
        if (ch === "\\") i++;
        else if (ch === "{") depth++;
        else if (ch === "}") depth--;
        i++;
      }
      if (depth) break; // unbalanced: leave the rest as it is
      if (text[i] === ",") i++;
      out += text.slice(pos, m.index);
      pos = i;
      re.lastIndex = i;
    }
    return out + text.slice(pos);
  }

  function splitBibEntries(text) {
    return text.split(/\n(?=@\w+\{)/).map((e) => e.trim()).filter((e) => /^@\w+\{/.test(e));
  }

  const bibNorm = (t) => String(t || "").replace(/[{}\\]/g, "").toLowerCase().replace(/[^a-z0-9\u00c0-\uffff]+/g, "");

  // Which entry key belongs to which Zotero item: by the stored citation key, else by title.
  function bibKeyTable(entries, items) {
    const byCite = new Map(), byTitle = new Map();
    for (const it of items) {
      let ck = "";
      try { ck = String(it.getField("citationKey") || ""); } catch (e) {}
      if (!ck) { try { ck = String(it.toJSON().citationKey || ""); } catch (e) {} }
      const key = String(it.key);
      if (ck) byCite.set(ck.trim(), key);
      const t = bibNorm(field(it, "title"));
      if (t) byTitle.set(t, byTitle.has(t) ? null : key);
    }
    return entries.map((e) => {
      const citekey = (e.match(/^@\w+\{([^,\s]+),/) || [])[1] || null;
      const tm = e.match(/\n\s*title\s*=\s*\{([\s\S]*?)\},?\s*\n/i);
      const key = byCite.get(String(citekey)) || (tm ? byTitle.get(bibNorm(tm[1])) : null) || null;
      return { citekey, key };
    });
  }

  // Regular items named by keys and/or held by a collection (with its subcollections).
  async function itemsForExport(libraryID, a) {
    let items = [];
    for (const k of a.keys || []) items.push(await getItemByKey(libraryID, k));
    if (a.collection) {
      const col = await resolveCollection(libraryID, a.collection, false);
      let ids = col.getChildItems(true, false);
      for (const sub of col.getDescendents(false, "collection")) {
        ids = ids.concat(Zotero.Collections.get(sub.id).getChildItems(true, false));
      }
      items = items.concat(await Zotero.Items.getAsync([...new Set(ids)]));
    }
    items = toTopLevel(items).filter((i) => i.isRegularItem());
    if (!items.length) throw new Error("Nothing to export: give keys or a collection that holds items");
    for (const i of items) await i.loadAllData();
    return items;
  }

  async function bibText(items, fmt, fields) {
    let text = await exportWithTranslator(items, BIB_TRANSLATORS[fmt]);
    if (fields !== "full" && fmt !== "ris") text = stripBibFields(text, ["abstract", "file", "keywords"]);
    return text.trim() + "\n";
  }

  // A file the bridge may write a bibliography to: inside the home folder, visible, named *.bib.
  function checkBibPath(path) {
    const kit = pathKit(homeDir());
    path = kit.norm(path);
    if (!kit.abs(path) || !kit.inside(path) || kit.rel(path).join("") === "") {
      throw new Error("path must be an absolute path inside the home folder " + kit.home);
    }
    const parts = kit.rel(path);
    if (parts.some((x) => x === ".." || x === "." || x === "")) throw new Error("path must not contain '..' or empty parts");
    if (parts.some((x) => x.startsWith("."))) throw new Error("Refusing to write into a hidden folder or file");
    if (parts.length > 1 && /^(Library|AppData|Applications)$/i.test(parts[0])) throw new Error("Refusing to write into " + parts[0]);
    if (!/\.bib$/i.test(path)) throw new Error("path must end in .bib");
    return path;
  }

  const scholarLink = (title) =>
    title ? "https://scholar.google.com/scholar?q=" + encodeURIComponent('"' + title + '"') : undefined;

  const cleanDOI = (d) => (String(d || "").match(/10\.\d{4,9}\/\S+/) || [""])[0].replace(/[.,;)]+$/, "");

  function getStyle(styleRef) {
    let id = styleRef || "apa";
    if (!/^https?:/.test(id)) id = "http://www.zotero.org/styles/" + id;
    const style = Zotero.Styles.get(id);
    if (!style) {
      const available = Object.values(Zotero.Styles.getVisible ? Zotero.Styles.getVisible() : [])
        .map((s) => s.styleID.replace("http://www.zotero.org/styles/", ""));
      throw new Error(`Citation style "${styleRef}" is not installed. Installed: ${available.join(", ")}`);
    }
    return style;
  }

  function getPane() {
    const win = Zotero.getMainWindow && Zotero.getMainWindow();
    return win && win.ZoteroPane ? win.ZoteroPane : null;
  }

  async function attachmentText(att, ensureIndexed) {
    if (!att.isFileAttachment()) return "";
    if (att.attachmentContentType === "text/plain") {
      const path = await att.getFilePathAsync();
      return path ? Zotero.File.getContentsAsync(path) : "";
    }
    const cacheFile = Zotero.FullText.getItemCacheFile(att);
    if (!cacheFile.exists() && ensureIndexed && (await att.fileExists())) {
      try {
        await Zotero.FullText.indexItems([att.id], { complete: true });
      } catch (e) {
        Zotero.debug("[Claude Bridge] indexing failed: " + e);
      }
    }
    if (cacheFile.exists()) {
      return Zotero.File.getContentsAsync(cacheFile.path);
    }
    return "";
  }

  // IOUtils/PathUtils are globals in chrome windows; fall back to the main window's copies
  function io() {
    return typeof IOUtils !== "undefined" ? IOUtils : Zotero.getMainWindow().IOUtils;
  }
  function pu() {
    return typeof PathUtils !== "undefined" ? PathUtils : Zotero.getMainWindow().PathUtils;
  }

  function markdownFileName(item) {
    const first = item.getCreatorsJSON()[0];
    const author = first ? (first.lastName || first.name || "") : "";
    const title = (field(item, "shortTitle") || field(item, "title") || (item.isNote() ? item.getNoteTitle() : "") || "untitled")
      .split(/\s+/).slice(0, 6).join(" ");
    const slug = `${author}${year(item)} ${title}`
      .normalize("NFKD").replace(/[̀-ͯ]/g, "")
      .replace(/[^\p{L}\p{N}]+/gu, "_").replace(/^_+|_+$/g, "").slice(0, 80);
    return `${slug || "item"}_${item.key}.md`;
  }

  const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/svg+xml"];

  async function itemToMarkdown(item, { fulltext, maxChars, assetsDir }) {
    const y = (v) => JSON.stringify(v == null ? "" : String(v));
    const title = item.isNote() ? item.getNoteTitle() : field(item, "title");
    const collections = item.getCollections().map((id) => collectionPath(Zotero.Collections.get(id)));
    const tags = item.getTags().map((t) => t.tag);
    const fm = [
      "---",
      `zotero_key: ${y(item.key)}`,
      `title: ${y(title)}`,
      `item_type: ${y(item.itemType)}`,
      `authors: [${creatorNames(item, 1000).map(y).join(", ")}]`,
      `year: ${y(year(item))}`,
    ];
    for (const f of ["publicationTitle", "proceedingsTitle", "bookTitle", "publisher", "DOI", "ISBN", "url"]) {
      const v = field(item, f);
      if (v) fm.push(`${f}: ${y(v)}`);
    }
    fm.push(`collections: [${collections.map(y).join(", ")}]`);
    fm.push(`tags: [${tags.map(y).join(", ")}]`);
    fm.push(`zotero_link: ${y(selectURI(item))}`);
    fm.push("---", "");
    const out = [fm.join("\n"), `# ${title || item.key}`, ""];
    out.push(`**Authors:** ${creatorNames(item, 1000).join("; ") || "—"}  `);
    const pub = field(item, "publicationTitle") || field(item, "proceedingsTitle") || field(item, "bookTitle");
    out.push(`**Published:** ${[pub, year(item)].filter(Boolean).join(", ") || "—"}  `);
    if (field(item, "DOI")) out.push(`**DOI:** https://doi.org/${field(item, "DOI")}  `);
    out.push(`**Zotero:** ${selectURI(item)}`, "");

    if (item.isNote()) {
      out.push(htmlToText(item.getNote()));
      return { text: out.join("\n") + "\n", hasFullText: false, images: 0 };
    }
    const abs = field(item, "abstractNote");
    if (abs) out.push("## Abstract", "", abs, "");

    const notes = item.isRegularItem() ? item.getNotes().map((id) => Zotero.Items.get(id)).filter(vis) : [];
    if (notes.length) {
      out.push("## Notes", "");
      for (const n of notes) out.push(htmlToText(n.getNote()), "", "---", "");
    }

    const atts = item.isAttachment() ? [item]
      : item.getAttachments().map((id) => Zotero.Items.get(id)).filter((x) => x && !x.deleted && vis(x));
    const ann = [];
    for (const att of atts) {
      if (!att.isFileAttachment() || !att.getAnnotations) continue;
      for (const an of att.getAnnotations()) {
        if (hid.has(an.id)) continue;
        const line = [
          `- p.${an.annotationPageLabel || "?"} (${an.annotationType})`,
          an.annotationText ? ` “${an.annotationText.replace(/\s+/g, " ")}”` : "",
          an.annotationComment ? ` — ${an.annotationComment.replace(/\s+/g, " ")}` : "",
        ].join("");
        ann.push(line);
      }
    }
    if (ann.length) out.push("## Annotations", "", ...ann, "");

    let images = 0;
    const imgLines = [];
    for (const att of atts) {
      if (!att.isFileAttachment() || !IMAGE_TYPES.includes(att.attachmentContentType)) continue;
      const src = await att.getFilePathAsync();
      if (!src) continue;
      await io().makeDirectory(assetsDir, { createAncestors: true, ignoreExisting: true });
      const name = `${att.key}_${pu().filename(src)}`;
      const dest = pu().join(assetsDir, name);
      if (!(await io().exists(dest))) await io().copy(src, dest);
      imgLines.push(`![${att.getField("title") || name}](assets/${encodeURI(name)})`, `Local file: ${dest}`, "");
      images++;
    }
    if (imgLines.length) out.push("## Images", "", ...imgLines);

    const links = atts.filter((att) => !att.isFileAttachment() && att.getField("url"));
    if (links.length) {
      out.push("## Links", "", ...links.map((l) => `- [${l.getField("title") || "link"}](${l.getField("url")})`), "");
    }

    let hasFullText = false;
    if (fulltext) {
      let budget = maxChars;
      for (const att of atts) {
        if (budget <= 0) break;
        const t = await attachmentText(att, true);
        if (!t || !t.trim()) continue;
        hasFullText = true;
        const chunk = t.length > budget ? t.slice(0, budget) + "\n…[truncated]" : t;
        budget -= chunk.length;
        const path = await att.getFilePathAsync();
        out.push(`## Full text: ${att.getField("title")} (${att.attachmentContentType})`, "");
        if (path) out.push(`Source file: ${path}`, "");
        out.push(chunk, "");
      }
    }
    return { text: out.join("\n") + "\n", hasFullText, images };
  }

  // ---------------------------------------------------------------------------
  // Tools
  // ---------------------------------------------------------------------------

  const LIB = {
    library_id: {
      type: "integer",
      description: "Library ID (from list_libraries). Omit for My Library.",
    },
  };

  // Hints for clients that ask the user before some calls. All four are always given, so that
  // no client has to fall back on defaults or guess from the tool name.
  //   destructiveHint: can change or take away something that was there before
  //   openWorldHint:   contacts servers on the internet
  const hints = (readOnly, destructive, idempotent, openWorld) => ({
    readOnlyHint: readOnly, destructiveHint: destructive, idempotentHint: idempotent, openWorldHint: openWorld,
  });
  const READ = hints(true, false, true, false);
  const ADD = hints(false, false, false, false);      // adds something each time
  const ADD_ONCE = hints(false, false, true, false);  // adds; repeating it changes nothing more
  const ADD_ONLINE = hints(false, false, true, true); // adds, using online services
  const CHANGE = hints(false, true, true, false);     // overwrites or takes away existing data

  const TOOLS = [
    // ---------------- read ----------------
    {
      name: "search_items",
      title: "Search Zotero",
      description:
        "Search the Zotero library. mode 'titleCreatorYear' (default) matches title/author/year; " +
        "'fields' matches all fields and tags; 'everything' also searches notes and the full text of PDFs. " +
        "Can be filtered by collection, tag and item type. Returns top-level items with their keys.",
      annotations: READ,
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Search words. May be empty if a filter is given." },
          mode: { type: "string", enum: ["titleCreatorYear", "fields", "everything"] },
          collection: { type: "string", description: "Collection key, name or path to search within" },
          tag: { type: "string" },
          item_type: { type: "string", description: "e.g. journalArticle, book, preprint, conferencePaper, thesis" },
          unfiled: { type: "boolean", description: "Only items that are in no collection" },
          limit: { type: "integer", default: 25 },
          offset: { type: "integer", default: 0 },
          ...LIB,
        },
      },
      async run(a) {
        const libraryID = getLibraryID(a);
        const s = new Zotero.Search();
        s.libraryID = libraryID;
        if (a.query && a.query.trim()) {
          s.addCondition("quicksearch-" + (a.mode || "titleCreatorYear"), "contains", a.query.trim());
        }
        if (a.collection) {
          const col = await resolveCollection(libraryID, a.collection, false);
          s.addCondition("collection", "is", col.key);
          s.addCondition("recursive", "true");
        }
        if (a.tag) s.addCondition("tag", "is", a.tag);
        if (a.item_type) s.addCondition("itemType", "is", a.item_type);
        if (a.unfiled) s.addCondition("unfiled", "true");
        if (!a.query && !a.collection && !a.tag && !a.item_type && !a.unfiled) {
          throw new Error("Give a query or at least one filter");
        }
        s.addCondition("deleted", "false");
        const ids = await s.search();
        let items = toTopLevel(await Zotero.Items.getAsync(ids))
          .filter((i) => i.isRegularItem() || i.isNote() || i.isAttachment());
        items.sort((x, y) => (y.dateModified > x.dateModified ? 1 : -1));
        const limit = a.limit || 25;
        const offset = Math.max(0, a.offset || 0);
        return { total: items.length, offset, items: items.slice(offset, offset + limit).map(summarize) };
      },
    },
    {
      name: "get_item",
      title: "Get item details",
      description:
        "Full metadata of one item by key: all fields, abstract, creators, tags, collections, " +
        "child notes (as text) and attachments (with local file paths). Each attachment has fileState: " +
        "local (the file is on this computer), to_download (not here, sync info says a copy can be fetched), " +
        "no_remote_metadata (a record only: not here and no sync info, e.g. not yet uploaded from the user's other " +
        "computer), missing (linked file not found) or url (web link). An attachment record is not proof of a file, " +
        "and a file that is not local may still exist on another computer.",
      annotations: READ,
      inputSchema: {
        type: "object",
        required: ["key"],
        properties: { key: { type: "string" }, ...LIB },
      },
      async run(a) {
        const item = await getItemByKey(getLibraryID(a), a.key);
        const json = item.toJSON();
        delete json.relations;
        json.key = item.key;
        json.libraryID = item.libraryID;
        json.zoteroLink = selectURI(item);
        json.collections = item.getCollections().map((id) => {
          const c = Zotero.Collections.get(id);
          return { key: c.key, path: collectionPath(c) };
        });
        if (item.isNote()) json.note = htmlToText(item.getNote());
        if (item.isAttachment()) json.fileState = await attachmentFileState(item);
        if (item.isRegularItem()) {
          json.scholarLink = scholarLink(field(item, "title"));
          json.notes = item.getNotes().filter((id) => !hid.has(id)).map((id) => {
            const n = Zotero.Items.get(id);
            return { key: n.key, text: htmlToText(n.getNote()) };
          });
          json.attachments = [];
          for (const id of item.getAttachments()) {
            const att = Zotero.Items.get(id);
            if (!att || att.deleted || hid.has(id)) continue;
            const fileState = await attachmentFileState(att);
            json.attachments.push({
              key: att.key,
              title: att.getField("title"),
              contentType: att.attachmentContentType,
              fileState,
              syncState: fileState && fileState !== "local" && fileState !== "url" ? att.attachmentSyncState : undefined,
              path: att.isFileAttachment() ? await att.getFilePathAsync() : undefined,
              url: att.getField("url") || undefined,
              hasFullText: att.isFileAttachment() && Zotero.FullText.getItemCacheFile(att).exists(),
            });
          }
        }
        return json;
      },
    },
    {
      name: "get_fulltext",
      title: "Read full text",
      description:
        "Read the extracted text of an item's PDF/EPUB/HTML attachment(s) (or of an attachment key). " +
        "Indexes the file first if needed. Use offset/max_chars to page through long papers. For more than one " +
        "paper, or to find passages about something, use read_items.",
      annotations: READ,
      inputSchema: {
        type: "object",
        required: ["key"],
        properties: {
          key: { type: "string", description: "Parent item key or attachment key" },
          offset: { type: "integer", default: 0 },
          max_chars: { type: "integer", default: 60000 },
          ...LIB,
        },
      },
      async run(a) {
        const item = await getItemByKey(getLibraryID(a), a.key);
        const atts = item.isAttachment()
          ? [item]
          : item.getAttachments().map((id) => Zotero.Items.get(id)).filter((x) => x && !x.deleted && vis(x));
        let text = "";
        const used = [];
        for (const att of atts) {
          const t = await attachmentText(att, true);
          if (t && t.trim()) {
            text += (text ? "\n\n" : "") + `===== ${att.getField("title")} (${att.key}) =====\n` + t;
            used.push(att.key);
          }
        }
        if (!text) {
          return "No full text available. The item has no indexed PDF/EPUB attachment. " +
            "Try find_pdf to fetch an open-access copy, or read the abstract via get_item.";
        }
        const offset = Math.max(0, a.offset || 0);
        const max = Math.min(a.max_chars || 60000, 180000);
        const chunk = text.slice(offset, offset + max);
        const header = `[chars ${offset}-${offset + chunk.length} of ${text.length}` +
          (offset + chunk.length < text.length ? `; continue with offset=${offset + chunk.length}` : "") + "]\n";
        return header + chunk;
      },
    },
    {
      name: "read_items",
      title: "Read several papers at once",
      description:
        "Read the text of many papers in ONE call, within one total size limit. Prefer this to calling " +
        "get_fulltext once per paper. Work in steps, cheapest first: (1) with query or queries, each paper answers " +
        "with the sentences that hold the words, each with its passage number (P12) and page, which is often " +
        "enough; a collection can be screened this way. (2) passages [\"KEY:P11-P13\"] returns those passages in " +
        "full, to read around a sentence before drawing a conclusion from it. (3) Without query, the full text " +
        "is returned, the limit being shared between the papers. Reference lists are left out and the omission is stated.",
      annotations: READ,
      inputSchema: {
        type: "object",
        properties: {
          keys: { type: "array", items: { type: "string" }, description: "Item or attachment keys" },
          collection: { type: "string", description: "Or a whole collection, with subcollections (key, name or path)" },
          query: {
            type: "string",
            description: "Return only passages about this: 2–4 words that occur together in the text (e.g. " +
              "\"boundary conductance MW\"); use \"quotes\" for a phrase. Ask again with other words rather than " +
              "reading full texts",
          },
          queries: {
            type: "array",
            items: { type: "string" },
            description: "Several such queries at once, e.g. synonyms or the same in another language " +
              "([\"boundary conductance\", \"interfacial thermal resistance\", \"界面热导\"]). A passage counts if it " +
              "matches any of them",
          },
          detail: {
            type: "string",
            enum: ["sentences", "passages"],
            default: "sentences",
            description: "With query: only the sentences that hold the words, or the whole passages (about 700 chars each)",
          },
          passages: {
            type: "array",
            items: { type: "string" },
            description: "Read these passages in full, by the numbers a query returned: [\"ABCD2345:P11-P13\", \"EFGH6789:P4\"]",
          },
          max_chars: { type: "integer", default: 50000, description: "Total size of the answer, at most 180000" },
          passages_per_item: { type: "integer", default: 4, description: "With query: the most passages per paper" },
          offset: { type: "integer", default: 0, description: "Without query, one key only: continue from here" },
          include_references: { type: "boolean", default: false },
          limit: { type: "integer", default: 50, description: "Most papers to look at, up to 200" },
          skip: { type: "integer", default: 0, description: "Papers to skip, to go on through a large collection" },
          ...LIB,
        },
      },
      async run(a) {
        const libraryID = getLibraryID(a);
        const errors = [];
        let items = [];
        const refs = parsePassageRefs(a.passages);
        for (const k of refs.size ? refs.keys() : a.keys || []) {
          try {
            items.push(await getItemByKey(libraryID, k));
          } catch (e) {
            errors.push(String(e.message || e));
          }
        }
        if (a.collection && !refs.size) {
          const col = await resolveCollection(libraryID, a.collection, false);
          let ids = col.getChildItems(true, false);
          for (const sub of col.getDescendents(false, "collection")) {
            ids = ids.concat(Zotero.Collections.get(sub.id).getChildItems(true, false));
          }
          items = items.concat(toTopLevel(await Zotero.Items.getAsync([...new Set(ids)])).filter((i) => !i.isNote()));
        }
        items = [...new Map(items.map((i) => [i.id, i])).values()];
        if (!items.length) throw new Error(errors.join("; ") || "Give keys or a collection");
        const found = items.length;
        const skip = Math.max(0, a.skip || 0);
        items = items.slice(skip, skip + Math.min(Math.max(a.limit || 50, 1), 200));
        const max = Math.min(Math.max(a.max_chars || 50000, 1000), 180000);
        const asked = [a.query, ...(Array.isArray(a.queries) ? a.queries : a.queries ? [a.queries] : [])].filter(Boolean);
        const groups = asked.map(queryTerms).filter((g) => g.length).slice(0, 8);
        if (asked.length && !groups.length) throw new Error("query has no usable words");
        // a sentence instead of search words must not silently return whole papers
        if (a.question && !groups.length && !refs.size) {
          throw new Error("question alone is not used: give query or queries, 2–4 words each that occur together in the text");
        }
        const offset = Math.max(0, a.offset || 0);
        if (offset && (groups.length || refs.size || items.length > 1)) throw new Error("offset works with a single key and no query");

        const docs = [];
        const noText = [];
        for (const item of items) {
          await item.loadAllData();
          const top = item.isTopLevelItem() ? item : Zotero.Items.get(item.parentItemID);
          const main = await mainText(item);
          const by = top.isRegularItem() ? [creatorNames(top)[0], year(top)].filter(Boolean).join(" ") : "";
          const d = { key: item.key, head: `## ${item.key} | ${by} | ${field(top, "title") || field(item, "title")}`, att: main.att };
          d.abstract = top.isRegularItem() ? field(top, "abstractNote") : "";
          if (main.text) {
            const r = a.include_references ? { body: main.text, cut: 0 } : splitReferences(main.text);
            d.text = r.body.trim();
            d.cut = r.cut;
            d.others = main.others;
          } else {
            const abstract = top.isRegularItem() ? field(top, "abstractNote") : "";
            if (!abstract) {
              noText.push(item.key);
              continue;
            }
            d.text = abstract;
            d.abstractOnly = true;
          }
          docs.push(d);
        }

        const out = [];
        const info = (d, extra) => {
          const bits = [extra];
          if (d.abstractOnly) bits.push("abstract only, no full text");
          if (d.cut) bits.push(`reference list omitted, ${d.cut} chars`);
          if (d.others && d.others.length && !groups.length && !refs.size) {
            bits.push("other files: " + d.others.slice(0, 5).map((x) => `${x.key} ${field(x, "title")}`).join(", "));
          }
          return `[${bits.filter(Boolean).join("; ")}]`;
        };
        for (const d of docs) d.note = (extra) => info(d, extra);
        if (refs.size) {
          out.push(...expandDocs(docs, refs, max));
        } else if (groups.length) {
          const full = a.detail === "passages";
          out.push(...screenDocs(docs, groups, {
            detail: full ? "passages" : "sentences",
            allowLoose: !a.collection,
            per: Math.min(Math.max(a.passages_per_item || 4, 1), 30),
            max,
          }));
        } else {
          const share = shareBudget(docs.map((d) => Math.max(0, d.text.length - offset)), max);
          docs.forEach((d, i) => {
            const end = offset + share[i];
            out.push(d.head);
            out.push(info(d, end < d.text.length
              ? `chars ${offset}-${end} of ${d.text.length}; continue: read_items keys ["${d.key}"] offset ${end}`
              : `chars ${offset}-${d.text.length} of ${d.text.length}, complete`));
            out.push(d.text.slice(offset, end), "");
          });
        }
        if (noText.length) out.push(`No text at all (try find_pdf): ${noText.join(" ")}`);
        if (errors.length) out.push("Errors: " + errors.join("; "));
        if (skip + items.length < found) out.push(`Looked at ${skip + items.length} of ${found} papers; continue with skip ${skip + items.length}.`);
        return out.join("\n");
      },
    },
    {
      name: "get_annotations",
      title: "Get PDF annotations",
      description: "Highlights, underlines and comments made in Zotero's PDF reader for an item.",
      annotations: READ,
      inputSchema: {
        type: "object",
        required: ["key"],
        properties: { key: { type: "string" }, ...LIB },
      },
      async run(a) {
        const item = await getItemByKey(getLibraryID(a), a.key);
        const atts = item.isAttachment()
          ? [item]
          : item.getAttachments().map((id) => Zotero.Items.get(id)).filter(vis);
        const out = [];
        for (const att of atts) {
          if (!att.isFileAttachment() || !att.getAnnotations) continue;
          for (const an of att.getAnnotations()) {
        if (hid.has(an.id)) continue;
            out.push({
              attachment: att.key,
              type: an.annotationType,
              page: an.annotationPageLabel,
              text: an.annotationText || undefined,
              comment: an.annotationComment || undefined,
              color: an.annotationColor,
              tags: an.getTags().map((t) => t.tag),
            });
          }
        }
        return out.length ? out : "No annotations.";
      },
    },
    {
      name: "library_map",
      title: "Library map (call first)",
      description:
        "Call this first in any task on the library. Returns the user's own guide (how the library is " +
        "organised, filing rules, what to ignore) and a compact live collection tree, one line per " +
        "collection: KEY name (items directly in it / items including subcollections). Much smaller than " +
        "list_collections. Use the keys with search_items. Use collection to open one branch, depth to go deeper. " +
        "Text after a dash is the start of that collection's folder note: what it holds, written by an agent to " +
        "help decide where to look. It is no source for what papers say. describe returns such notes in full.",
      annotations: READ,
      inputSchema: {
        type: "object",
        properties: {
          collection: { type: "string", description: "Only this branch (key, name or path)" },
          depth: { type: "integer", default: 2, description: "Levels of the tree to show" },
          include_hidden: { type: "boolean", default: false, description: "Also show collections the guide hides" },
          describe: {
            type: "array",
            items: { type: "string" },
            description: "Collections (key, name or path, up to 30) whose folder notes to return in full",
          },
          ...LIB,
        },
      },
      async run(a) {
        const libraryID = getLibraryID(a);
        const isUser = libraryID === Zotero.Libraries.userLibraryID;
        const notes = isUser ? await findGuideNotes() : [];
        const folderNotes = await findFolderNotes(libraryID);
        const records = await readFolderRecords();
        const noteIDs = new Set([...folderNotes.values()].flat().map((n) => n.id));
        const noteOf = (c) => {
          const list = folderNotes.get(c.id);
          if (!list) return null;
          const text = folderNoteText(list[0]);
          return { note: list[0], text, more: list.length - 1, state: folderNoteState(records[c.key], list[0], folderMembers(c, noteIDs)) };
        };
        const guide = notes.length ? htmlToText(notes[0].getNote()) : "";
        const hidden = a.include_hidden ? new Set() : hiddenCollections(guide);
        const root = a.collection ? await resolveCollection(libraryID, a.collection, false) : null;
        const depth = Math.min(Math.max(a.depth || 2, 1), 10);

        const all = Zotero.Collections.getByLibrary(libraryID, true).filter((c) => !c.deleted);
        const children = new Map();
        for (const c of all) {
          const k = c.parentID || 0;
          if (!children.has(k)) children.set(k, []);
          children.get(k).push(c);
        }
        for (const l of children.values()) {
          l.sort((x, y) => x.name.localeCompare(y.name, undefined, { numeric: true }));
        }
        const inside = new Map(); // collection id -> set of item ids, subcollections included
        const collect = (c) => {
          if (inside.has(c.id)) return inside.get(c.id);
          const set = new Set(c.getChildItems(true, false).filter((id) => !noteIDs.has(id)));
          for (const sub of children.get(c.id) || []) collect(sub).forEach((id) => set.add(id));
          inside.set(c.id, set);
          return set;
        };
        const lines = [];
        const hiddenNames = [];
        let deeper = 0;
        const walk = (c, level) => {
          if (c !== root && (hidden.has(c.key.toLowerCase()) || hidden.has(collectionPath(c).toLowerCase()))) {
            hiddenNames.push(collectionPath(c));
            return;
          }
          const subs = children.get(c.id) || [];
          const own = c.getChildItems(true, false).filter((id) => !noteIDs.has(id)).length;
          lines.push({
            level,
            c,
            text: "  ".repeat(level) + `${c.key} ${c.name} (${own}${subs.length ? "/" + collect(c).size : ""})` +
              (subs.length && level + 1 >= depth ? ` +${subs.length} sub` : ""),
          });
          if (level + 1 < depth) subs.forEach((x) => walk(x, level + 1));
          else deeper += subs.length;
        };
        if (root) walk(root, 0);
        else (children.get(0) || []).forEach((c) => walk(c, 0));

        const out = [];
        out.push("# Guide written by the user");
        out.push(guide || (isUser
          ? "(none yet: after learning the structure, offer to save one with set_library_guide)"
          : "(guides are kept in My Library)"));
        if (notes.length > 1) out.push(`(${notes.length} notes are tagged ${GUIDE_TAG}; using the latest, ${notes[0].key})`);
        // The start of each folder note goes on its line, within a budget; the second level first, since
        // the guide already speaks about the top level.
        let budget = 2600;
        let without = 0;
        let marked = 0;
        const order = [...lines].sort((x, y) => Math.abs(x.level - 1) - Math.abs(y.level - 1));
        for (const l of order) {
          const n = noteOf(l.c);
          if (!n) {
            without++;
            continue;
          }
          const first = n.text.split("\n")[0].slice(0, 64);
          if (first && budget >= first.length) {
            l.text += ` — ${first}${first.length < n.text.length ? "…" : ""}`;
            budget -= first.length;
          } else {
            l.text += " §";
            marked++;
          }
          if (n.state) l.text += " (note may be outdated)";
        }
        out.push("", `# Collections, live: KEY name (direct/with subcollections)${root ? ", branch " + collectionPath(root) : ""}`);
        out.push(...lines.map((l) => l.text));
        if (folderNotes.size) {
          out.push(`(after a dash: the start of the folder note, what the collection holds${marked ? "; § has a note not shown" : ""}; ` +
            `full text: describe ["KEY", …]${without ? `; ${without} shown collections have none` : ""})`);
        }
        if (deeper) out.push(`(${deeper} subcollections below this depth: pass collection or a larger depth)`);
        if (hiddenNames.length) out.push(`Hidden by the guide: ${hiddenNames.join("; ")}`);
        const wanted = [].concat(a.describe || []).slice(0, 30);
        if (wanted.length) {
          out.push("", "# Folder notes (what each collection holds; read the papers for what they say)");
          let left = 12000;
          for (const ref of wanted) {
            let c;
            try {
              c = await resolveCollection(libraryID, ref, false);
            } catch (e) {
              out.push(`${ref}: ${e.message || e}`);
              continue;
            }
            const n = noteOf(c);
            if (!n) {
              out.push(`${c.key} ${collectionPath(c)}: no folder note`);
              continue;
            }
            if (left < n.text.length) {
              out.push(`${c.key} ${collectionPath(c)}: left out, ask again for fewer`);
              continue;
            }
            left -= n.text.length;
            out.push(`## ${c.key} ${collectionPath(c)}` + (n.state ? ` (may be outdated: ${n.state})` : "") +
              (n.more ? ` (${n.more + 1} notes here, latest shown)` : ""), n.text, "");
          }
        }
        return out.join("\n");
      },
    },
    {
      name: "set_collection_summary",
      title: "Write a collection's folder note",
      description:
        "Write or replace the folder note of one collection: a few sentences on what it holds (subject, " +
        "materials, methods, kinds of items) and where neighbouring things are kept instead. It is stored as a " +
        "standalone Zotero note in that collection, tagged 'collection-summary'; library_map shows its start " +
        "on the collection's line and says when the collection has changed much since. Name no papers and give " +
        "no findings: papers come and go, and what they say is read from the papers. A note the user has " +
        "edited, or one this Zotero did not write, is replaced only with overwrite: true, after showing them.",
      annotations: CHANGE,
      write: true,
      inputSchema: {
        type: "object",
        required: ["collection", "content"],
        properties: {
          collection: { type: "string", description: "Key, name or path" },
          content: { type: "string", description: "Plain text, at most 800 characters, in English unless the user asks for another language (a second paragraph may repeat it in their language); the first sentence is what library_map shows" },
          title: { type: "string", description: "Heading of the note; default 'Folder note: <collection name>'" },
          overwrite: { type: "boolean", default: false },
          ...LIB,
        },
      },
      async run(a) {
        const libraryID = getLibraryID(a);
        assertEditable(libraryID);
        const content = String(a.content || "").replace(/\r/g, "").replace(/\n{2,}/g, "\n").trim();
        if (!content) throw new Error("content is empty");
        if (content.length > 800) throw new Error(`Keep a folder note under 800 characters (this has ${content.length}): what it holds, not a review`);
        const col = await resolveCollection(libraryID, a.collection, false);
        const all = await findFolderNotes(libraryID);
        const here = all.get(col.id) || [];
        if (here.length > 1) {
          throw new Error(`${here.length} notes tagged ${FOLDER_TAG} are in this collection (${here.map((n) => n.key).join(", ")}): ` +
            "ask the user which one to keep before writing");
        }
        const records = await readFolderRecords();
        const rec = records[col.key];
        let note = here[0];
        let status = "added";
        if (note) {
          const current = folderNoteText(note);
          const ours = rec && rec.note === note.key && rec.hash === textHash(current);
          if (!ours && !a.overwrite) {
            throw new Error(`The folder note ${note.key} was edited by the user or written elsewhere. Show them both texts; ` +
              "replace it with overwrite: true only when they agree. Current text: " + current.slice(0, 600));
          }
          status = current === content ? "unchanged" : "replaced";
        } else {
          note = new Zotero.Item("note");
          note.libraryID = libraryID;
          note.addTag(FOLDER_TAG);
          note.setCollections([col.id]);
        }
        if (status !== "unchanged") {
          const title = String(a.title || `Folder note: ${col.name}`).replace(/\s+/g, " ").trim();
          note.setNote(`<div data-schema-version="9"><h1>${escapeHTML(title)}</h1>` +
            content.split("\n").map((l) => `<p>${escapeHTML(l)}</p>`).join("") + "</div>");
          await note.saveTx();
        }
        const noteIDs = new Set([...all.values()].flat().map((n) => n.id).concat(note.id));
        records[col.key] = {
          note: note.key,
          hash: textHash(folderNoteText(note)),
          date: new Date().toISOString().slice(0, 10),
          ...folderMembers(col, noteIDs),
        };
        await Zotero.File.putContentsAsync(folderRecordFile(), JSON.stringify(records));
        return { status, key: note.key, collection: collectionPath(col), chars: content.length, zoteroLink: selectURI(note) };
      },
    },
    {
      name: "set_library_guide",
      title: "Save the library guide",
      description:
        "Save the guide that library_map returns: a short description of how the library is organised, filing " +
        "rules and what to ignore. Stored as a standalone Zotero note tagged 'zotero-map', so it syncs and every " +
        "agent sees the same text. Keep it to rules, not lists of papers. A line 'hide: Old; Temp/Junk' (collection " +
        "paths or keys, separated by ;) keeps those collections out of the map. Show the user the text first. " +
        "If a guide exists, replace: true is required.",
      annotations: CHANGE,
      write: true,
      inputSchema: {
        type: "object",
        required: ["content"],
        properties: {
          content: { type: "string", description: "Plain text or Markdown, stored as written" },
          replace: { type: "boolean", default: false },
        },
      },
      async run(a) {
        const libraryID = Zotero.Libraries.userLibraryID;
        assertEditable(libraryID);
        const content = String(a.content || "").trim();
        if (!content) throw new Error("content is empty");
        if (content.length > 20000) throw new Error("Keep the guide under 20000 characters");
        const notes = await findGuideNotes();
        if (notes.length && !a.replace) {
          throw new Error(`A guide already exists (note ${notes[0].key}). Read it with library_map, merge, then pass replace: true.`);
        }
        const note = notes[0] || new Zotero.Item("note");
        if (!notes.length) {
          note.libraryID = libraryID;
          note.addTag(GUIDE_TAG);
        }
        note.setNote(`<div data-schema-version="9"><h1>Library guide (zotero-map)</h1><pre>${escapeHTML(content)}</pre></div>`);
        await note.saveTx();
        return { status: notes.length ? "replaced" : "added", key: note.key, chars: content.length, zoteroLink: selectURI(note) };
      },
    },
    {
      name: "search_annotations",
      title: "Search highlights and comments",
      description:
        "Search the user's own PDF/EPUB annotations across the whole library: highlighted or underlined text and " +
        "comments. These are the passages the user picked out, so they are a good first screen before full text. " +
        "Filter by words, color, type, collection, annotation tag, date, or only those with comments. Results are " +
        "grouped by paper, latest annotated first, in reading order. Link to one: " +
        "zotero://open-pdf/library/items/<attachment>?annotation=<key>.",
      annotations: READ,
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Words that must all occur in the annotated text or comment. Empty: no word filter" },
          color: {
            type: "string",
            description: "yellow, red, green, blue, purple, magenta, orange, gray, or a hex value like #ffd400",
          },
          type: { type: "string", enum: ["highlight", "underline", "note", "text", "image", "ink"] },
          collection: { type: "string", description: "Collection key, name or path (subcollections included)" },
          key: { type: "string", description: "Only this item" },
          tag: { type: "string", description: "Tag on the annotation itself" },
          with_comment: { type: "boolean", description: "Only annotations that carry a comment" },
          since: { type: "string", description: "Made or changed on or after this date, YYYY-MM-DD" },
          limit: { type: "integer", default: 50 },
          offset: { type: "integer", default: 0 },
          max_chars: { type: "integer", default: 600, description: "Cut each text to this length" },
          ...LIB,
        },
      },
      async run(a) {
        const libraryID = getLibraryID(a);
        const words = foldText(a.query).split(" ").filter(Boolean);
        let color = null;
        if (a.color) {
          const c = String(a.color).trim().toLowerCase().replace("grey", "gray");
          color = ANNOTATION_COLORS[c] || (/^#[0-9a-f]{6}$/.test(c) ? c : null);
          if (!color) throw new Error(`Unknown color "${a.color}". Use ${Object.keys(ANNOTATION_COLORS).join(", ")} or #rrggbb`);
        }
        if (a.since && !/^\d{4}-\d{2}-\d{2}$/.test(a.since)) throw new Error("since must be YYYY-MM-DD");

        let only = null; // allowed top-level item ids
        if (a.key) {
          const item = await getItemByKey(libraryID, a.key);
          only = new Set([item.parentItemID || item.id]);
        } else if (a.collection) {
          const col = await resolveCollection(libraryID, a.collection, false);
          only = new Set(col.getChildItems(true, false));
          for (const sub of col.getDescendents(false, "collection")) {
            Zotero.Collections.get(sub.id).getChildItems(true, false).forEach((id) => only.add(id));
          }
        }

        const rows = await Zotero.DB.queryAsync(
          "SELECT A.itemID AS id, A.type AS type, A.text AS text, A.comment AS comment, A.color AS color, " +
          "A.pageLabel AS page, A.sortIndex AS sortIndex, I.key AS key, I.dateAdded AS added, " +
          "I.dateModified AS modified, F.key AS file, COALESCE(T.parentItemID, T.itemID) AS topID " +
          "FROM itemAnnotations A JOIN items I ON I.itemID=A.itemID " +
          "JOIN itemAttachments T ON T.itemID=A.parentItemID JOIN items F ON F.itemID=T.itemID " +
          "WHERE I.libraryID=? AND A.itemID NOT IN (SELECT itemID FROM deletedItems) " +
          "AND T.itemID NOT IN (SELECT itemID FROM deletedItems) " +
          "AND COALESCE(T.parentItemID, T.itemID) NOT IN (SELECT itemID FROM deletedItems)",
          [libraryID]
        );
        let tagged = null;
        if (a.tag) {
          tagged = new Set(await Zotero.DB.columnQueryAsync(
            "SELECT itemID FROM itemTags JOIN tags USING (tagID) WHERE name=? COLLATE NOCASE", [a.tag]
          ));
        }
        const hits = [];
        for (const r of rows) {
          if (hid.has(r.id) || hid.has(r.topID)) continue;
          const type = ANNOTATION_TYPES[r.type] || String(r.type);
          if (a.type && type !== a.type) continue;
          if (color && String(r.color || "").toLowerCase() !== color) continue;
          if (a.with_comment && !String(r.comment || "").trim()) continue;
          if (a.since && r.modified < a.since && r.added < a.since) continue;
          if (only && !only.has(r.topID)) continue;
          if (tagged && !tagged.has(r.id)) continue;
          const comment = htmlToText(r.comment);
          if (words.length && !matchesWords((r.text || "") + " " + comment, words)) continue;
          hits.push({ id: r.id, type, text: r.text || "", comment, color: r.color, page: r.page, sort: r.sortIndex,
            key: r.key, added: r.added, file: r.file, top: r.topID });
        }
        const latest = new Map();
        for (const h of hits) if (!(latest.get(h.top) >= h.added)) latest.set(h.top, h.added);
        hits.sort((x, y) => {
          if (x.top !== y.top) {
            const p = latest.get(x.top), q = latest.get(y.top);
            return p === q ? x.top - y.top : p < q ? 1 : -1;
          }
          if (x.file !== y.file) return x.file < y.file ? -1 : 1;
          return x.sort < y.sort ? -1 : x.sort > y.sort ? 1 : 0;
        });

        const offset = Math.max(0, a.offset || 0);
        const page = hits.slice(offset, offset + Math.min(Math.max(a.limit || 50, 1), 500));
        const max = Math.max(a.max_chars || 600, 50);
        const cut = (t) => (t.length > max ? t.slice(0, max) + "…" : t);
        const papers = [];
        let current = null;
        for (const h of page) {
          if (!current || current.id !== h.top) {
            const item = await Zotero.Items.getAsync(h.top);
            current = { id: h.top, out: {
              key: item.key, title: field(item, "title"),
              by: item.isRegularItem() ? [creatorNames(item)[0], year(item)].filter(Boolean).join(" ") : "",
              annotations: [],
            } };
            papers.push(current);
          }
          const an = await Zotero.Items.getAsync(h.id);
          const tags = an.getTags().map((t) => t.tag);
          const o = { key: h.key, attachment: h.file, page: h.page || "", type: h.type, color: colorName(h.color) };
          if (h.text) o.text = cut(h.text.replace(/\s+/g, " ").trim());
          if (h.comment) o.comment = cut(h.comment);
          if (tags.length) o.tags = tags;
          current.out.annotations.push(o);
        }
        return { total: hits.length, papers: latest.size, offset, shown: page.length, results: papers.map((x) => x.out) };
      },
    },
    {
      name: "list_collections",
      title: "List collections",
      description:
        "All collections (folders) in a library with key, full path and item count. Long in big libraries: " +
        "use library_map unless you need every collection.",
      annotations: READ,
      inputSchema: { type: "object", properties: { ...LIB } },
      async run(a) {
        const libraryID = getLibraryID(a);
        return Zotero.Collections.getByLibrary(libraryID, true)
          .filter((c) => !c.deleted)
          .map((c) => ({
            key: c.key,
            path: collectionPath(c),
            items: c.getChildItems(true, false).length,
          }))
          .sort((x, y) => x.path.localeCompare(y.path));
      },
    },
    {
      name: "get_collection_items",
      title: "Items in collection",
      description: "List items in a collection (by key, name or path).",
      annotations: READ,
      inputSchema: {
        type: "object",
        required: ["collection"],
        properties: {
          collection: { type: "string" },
          include_subcollections: { type: "boolean", default: false },
          limit: { type: "integer", default: 100 },
          offset: { type: "integer", default: 0 },
          ...LIB,
        },
      },
      async run(a) {
        const libraryID = getLibraryID(a);
        const col = await resolveCollection(libraryID, a.collection, false);
        let ids = col.getChildItems(true, false);
        if (a.include_subcollections) {
          for (const sub of col.getDescendents(false, "collection")) {
            ids = ids.concat(Zotero.Collections.get(sub.id).getChildItems(true, false));
          }
        }
        const items = toTopLevel(await Zotero.Items.getAsync([...new Set(ids)]));
        const offset = Math.max(0, a.offset || 0);
        return {
          collection: collectionPath(col),
          total: items.length,
          offset,
          items: items.slice(offset, offset + (a.limit || 100)).map(summarize),
        };
      },
    },
    {
      name: "recent_items",
      title: "Recently added",
      description: "Most recently added items in a library.",
      annotations: READ,
      inputSchema: {
        type: "object",
        properties: { limit: { type: "integer", default: 20 }, ...LIB },
      },
      async run(a) {
        const libraryID = getLibraryID(a);
        const ids = await Zotero.DB.columnQueryAsync(
          "SELECT itemID FROM items WHERE libraryID=? " +
          "AND itemID NOT IN (SELECT itemID FROM deletedItems) " +
          "AND itemID NOT IN (SELECT itemID FROM itemAttachments WHERE parentItemID IS NOT NULL) " +
          "AND itemID NOT IN (SELECT itemID FROM itemNotes WHERE parentItemID IS NOT NULL) " +
          "AND itemID NOT IN (SELECT itemID FROM itemAnnotations) " +
          "ORDER BY dateAdded DESC LIMIT ?",
          [libraryID, a.limit || 20]
        );
        return (await Zotero.Items.getAsync(ids)).filter(vis).map(summarize);
      },
    },
    {
      name: "get_selected_items",
      title: "Items selected in Zotero",
      description:
        "The items the user currently has selected in the Zotero window, plus the open collection. " +
        "Use when the user says 'this paper' / 'the ones I selected'.",
      annotations: READ,
      inputSchema: { type: "object", properties: {} },
      async run() {
        const pane = getPane();
        if (!pane) throw new Error("Zotero main window is not open");
        const col = pane.getSelectedCollection && pane.getSelectedCollection();
        return {
          collection: col ? { key: col.key, path: collectionPath(col) } : null,
          items: pane.getSelectedItems().filter(vis).map(summarize),
        };
      },
    },
    {
      name: "list_libraries",
      title: "List libraries",
      description: "My Library and group libraries, with IDs and whether they are editable.",
      annotations: READ,
      inputSchema: { type: "object", properties: {} },
      async run() {
        return Zotero.Libraries.getAll().filter((l) => l.libraryType !== "feed").map((l) => ({
          library_id: l.libraryID,
          name: l.name,
          type: l.libraryType,
          editable: l.editable,
        }));
      },
    },
    {
      name: "export_citations",
      title: "Export citations (BibTeX for LaTeX, RIS, bibliography)",
      description:
        "Export items as BibTeX or BibLaTeX for a LaTeX .bib file, as RIS or CSL JSON, or format them as a " +
        "bibliography or in-text citations with a CSL style (default 'apa'; e.g. 'ieee', 'nature' if installed). " +
        "Name the items with keys, or give a collection (its subcollections are included). In BibTeX the entry " +
        "key is the item's citation key in Zotero, so it stays the same from one export to the next: cite with " +
        "it. BibTeX comes without the abstract, file and keywords (the user's tags) fields unless fields is 'full'. The text is returned, " +
        "nothing is written: past max_chars the remaining entries are named in a closing comment. To put a " +
        "whole .bib file on disk without reading it, use export_bib_file.",
      annotations: READ,
      inputSchema: {
        type: "object",
        properties: {
          keys: { type: "array", items: { type: "string" } },
          collection: { type: "string", description: "Key, name or path; every item in it and its subcollections" },
          format: {
            type: "string",
            enum: ["bibliography", "citation", "bibtex", "biblatex", "ris", "csljson"],
            default: "bibliography",
          },
          fields: { type: "string", enum: ["lean", "full"], default: "lean", description: "bibtex/biblatex: 'full' keeps abstract, file and keywords" },
          max_chars: { type: "integer", default: 60000, description: "bibtex/biblatex: stop after this much text" },
          style: { type: "string", description: "CSL style ID for bibliography/citation" },
          ...LIB,
        },
      },
      async run(a) {
        const libraryID = getLibraryID(a);
        const fmt = a.format || "bibliography";
        if (fmt === "bibtex" || fmt === "biblatex") {
          const items = await itemsForExport(libraryID, a);
          const text = await bibText(items, fmt, a.fields);
          const max = Math.max(2000, a.max_chars || 60000);
          if (text.length <= max) return text;
          const entries = splitBibEntries(text);
          const table = bibKeyTable(entries, items);
          let out = "", n = 0;
          while (n < entries.length && out.length + entries[n].length + 2 <= max) out += entries[n++] + "\n\n";
          if (!n) out = entries[n++] + "\n\n";
          const rest = table.slice(n).map((t) => t.key || t.citekey);
          return out + `% ${n} of ${entries.length} entries shown (max_chars ${max}). Not shown: ${rest.join(" ")}\n` +
            "% Call again with those keys, or write the whole file with export_bib_file.\n";
        }
        let items;
        if (a.collection) items = await itemsForExport(libraryID, a);
        else {
          items = [];
          for (const k of a.keys || []) items.push(await getItemByKey(libraryID, k));
          if (!items.length) throw new Error("No keys given");
        }
        if (BIB_TRANSLATORS[fmt]) return exportWithTranslator(items, BIB_TRANSLATORS[fmt]);
        if (fmt === "csljson") {
          return items.map((i) => Zotero.Utilities.Item.itemToCSLJSON(i));
        }
        const style = getStyle(a.style);
        const locale = Zotero.Prefs.get("export.quickCopy.locale") || "en-US";
        const engine = style.getCiteProc(locale, "text");
        return Zotero.Cite.makeFormattedBibliographyOrCitationList(
          engine, items.filter((i) => i.isRegularItem()), "text", fmt === "citation"
        );
      },
    },
    {
      name: "export_bib_file",
      title: "Write a .bib file for LaTeX",
      description:
        "Write the BibTeX (or BibLaTeX) of the given items, or of a whole collection with its subcollections, " +
        "to a .bib file on this computer, and return only the list of entry keys (citekey and Zotero item key), " +
        "so a large bibliography costs few tokens. The entry key is the item's citation key in Zotero. The file " +
        "must lie inside the user's home folder, in no hidden or system folder, and end in .bib. An existing " +
        "file is kept unless overwrite is true; then the old file is first moved beside it as " +
        "<name>.previous-<time>.bib. This writes a file to disk and changes nothing in Zotero. " +
        "To read BibTeX text without writing, use export_citations.",
      annotations: ADD_ONCE,
      inputSchema: {
        type: "object",
        required: ["path"],
        properties: {
          path: { type: "string", description: "Absolute path of the .bib file, inside the home folder" },
          keys: { type: "array", items: { type: "string" } },
          collection: { type: "string", description: "Key, name or path; every item in it and its subcollections" },
          format: { type: "string", enum: ["bibtex", "biblatex"], default: "bibtex" },
          fields: { type: "string", enum: ["lean", "full"], default: "lean", description: "'full' keeps abstract, file and keywords" },
          overwrite: { type: "boolean", default: false },
          ...LIB,
        },
      },
      async run(a) {
        const libraryID = getLibraryID(a);
        const path = checkBibPath(a.path);
        const fmt = a.format === "biblatex" ? "biblatex" : "bibtex";
        const items = await itemsForExport(libraryID, a);
        const text = await bibText(items, fmt, a.fields);
        const entries = bibKeyTable(splitBibEntries(text), items);
        let status = "written", previous;
        if (await io().exists(path)) {
          if ((await fileInfo(path)).type !== "regular") throw new Error("path is not a file: " + path);
          if ((await Zotero.File.getContentsAsync(path)) === text) status = "unchanged";
          else if (!a.overwrite) {
            throw new Error("File exists: " + path + ". Pass overwrite: true to replace it (the old file is kept beside it).");
          } else {
            previous = path.replace(/\.bib$/i, "") + ".previous-" + new Date().toISOString().replace(/[:.]/g, "-") + ".bib";
            await io().move(path, previous);
            status = "replaced";
          }
        } else {
          await io().makeDirectory(pu().parent(path), { createAncestors: true, ignoreExisting: true });
        }
        if (status !== "unchanged") await Zotero.File.putContentsAsync(path, text);
        const seen = new Set(), dup = [];
        for (const e of entries) { if (seen.has(e.citekey)) dup.push(e.citekey); seen.add(e.citekey); }
        return {
          status, file: path, previous, format: fmt, entries: entries.length, chars: text.length,
          duplicateCitekeys: dup.length ? dup : undefined,
          withoutItemKey: entries.filter((e) => !e.key).length || undefined,
          citekeys: entries.map((e) => `${e.citekey}${e.key ? " " + e.key : ""}`),
        };
      },
    },
    {
      name: "citation_counts",
      title: "Look up citation counts online",
      description:
        "How often items have been cited, from Crossref (default) or OpenAlex: public services that need no " +
        "key. This tool goes online: for each item it sends that item's DOI, or its title when it has no DOI, " +
        "and nothing else from the library. A title match is reported as such with the title found, check it. " +
        "At most 25 items a call. Each result also carries a Google Scholar search link for the user to open " +
        "(Scholar itself has no interface for programs and is not contacted). Counts differ between sources.",
      annotations: hints(true, false, true, true),
      inputSchema: {
        type: "object",
        required: ["keys"],
        properties: {
          keys: { type: "array", items: { type: "string" }, maxItems: 25 },
          source: { type: "string", enum: ["crossref", "openalex"], default: "crossref" },
          ...LIB,
        },
      },
      async run(a) {
        const libraryID = getLibraryID(a);
        const keys = (a.keys || []).slice(0, 25);
        if (!keys.length) throw new Error("No keys given");
        const src = a.source === "openalex" ? "openalex" : "crossref";
        const get = async (url) => {
          const r = await Zotero.HTTP.request("GET", url, { responseType: "json", timeout: 20000, successCodes: false });
          if (r.status === 404) return null;
          if (r.status !== 200) throw new Error("HTTP " + r.status);
          return r.response;
        };
        const out = [];
        for (const k of keys) {
          const item = await getItemByKey(libraryID, k);
          const title = field(item, "title");
          const doi = cleanDOI(field(item, "DOI") || field(item, "url"));
          const row = { key: item.key, title: title.slice(0, 120), doi: doi || undefined, source: src, scholar: scholarLink(title) };
          try {
            if (src === "crossref") {
              let w = doi ? (await get("https://api.crossref.org/works/" + encodeURIComponent(doi)) || {}).message : null;
              if (w) row.matchedBy = "doi";
              else if (title) {
                const r = await get("https://api.crossref.org/works?rows=1&select=DOI,title,is-referenced-by-count&query.bibliographic=" + encodeURIComponent(title));
                w = r && r.message.items[0];
                if (w) { row.matchedBy = "title"; row.matchedTitle = ((w.title || [])[0] || "").slice(0, 120); row.matchedDOI = w.DOI; row.sameTitle = bibNorm(row.matchedTitle) === bibNorm(title); }
              }
              if (w) row.citedBy = w["is-referenced-by-count"];
              else row.error = "not found";
            } else {
              let w = doi ? await get("https://api.openalex.org/works/https://doi.org/" + encodeURIComponent(doi).replace(/%2F/g, "/") + "?select=id,doi,title,cited_by_count") : null;
              if (w) row.matchedBy = "doi";
              else if (title) {
                const r = await get("https://api.openalex.org/works?per-page=1&select=id,doi,title,cited_by_count&search=" + encodeURIComponent(title));
                w = r && r.results[0];
                if (w) { row.matchedBy = "title"; row.matchedTitle = (w.title || "").slice(0, 120); row.matchedDOI = w.doi; row.sameTitle = bibNorm(row.matchedTitle) === bibNorm(title); }
              }
              if (w) { row.citedBy = w.cited_by_count; row.openalex = w.id; }
              else row.error = "not found";
            }
          } catch (e) {
            row.error = String(e.message || e).slice(0, 120);
          }
          out.push(row);
        }
        return out;
      },
    },

    // ---------------- write (additive only, never deletes) ----------------
    {
      name: "add_by_identifier",
      title: "Add paper by DOI/arXiv/ISBN/PMID",
      description:
        "Add one or more papers to Zotero from identifiers (DOI, arXiv ID, ISBN, PMID; may be mixed in " +
        "free text or as DOI/arXiv URLs). Zotero fetches complete metadata itself and, by default, tries " +
        "to attach an open-access PDF. Existing items with the same identifier are reused, not duplicated. " +
        "Optionally file into a collection (created if missing) and add tags.",
      annotations: ADD_ONLINE,
      write: true,
      inputSchema: {
        type: "object",
        required: ["identifiers"],
        properties: {
          identifiers: {
            oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
            description: "e.g. '10.1038/s41586-021-03819-2' or ['arXiv:2401.01234', '978-0262035613']",
          },
          collection: { type: "string", description: "Collection key, name or path like 'Reading/2026'" },
          tags: { type: "array", items: { type: "string" } },
          attach_pdf: { type: "boolean", default: true },
          ...LIB,
        },
      },
      async run(a) {
        const libraryID = getLibraryID(a);
        assertEditable(libraryID);
        // Zotero's extractIdentifiers() returns only one identifier *type* per call
        // (DOIs win over arXiv etc.), so parse each entry/line on its own.
        const pieces = [].concat(a.identifiers).join("\n").split(/[\n,;]+|\s{2,}/)
          .map((s) => s.trim()
            .replace(/^https?:\/\/(dx\.)?doi\.org\//i, "")
            .replace(/^https?:\/\/(www\.)?arxiv\.org\/(abs|pdf)\/([^\s?#]+?)(v\d+)?(\.pdf)?$/i, "arXiv:$3"))
          .filter(Boolean);
        const idents = [];
        const unrecognised = [];
        for (const p of pieces) {
          const found = Zotero.Utilities.extractIdentifiers(p);
          if (found.length) idents.push(...found);
          else unrecognised.push(p);
        }
        if (!idents.length) throw new Error("No DOI, arXiv ID, ISBN or PMID recognised in: " + pieces.join(" | "));
        const col = await resolveCollection(libraryID, a.collection, true);
        const results = [];
        for (const ident of idents) {
          const label = Object.entries(ident).map(([k, v]) => `${k}:${v}`).join(" ");
          try {
            let item = await findExisting(libraryID, ident);
            let status = "existing";
            let slow = false;
            if (!item) {
              const tr = new Zotero.Translate.Search();
              tr.setIdentifier(ident);
              const translators = await tr.getTranslators();
              if (!translators.length) throw new Error("no translator can resolve this identifier");
              tr.setTranslator(translators);
              const newItems = await waitAtMost(tr.translate({
                libraryID,
                collections: col ? [col.id] : false,
                saveAttachments: !!(a.attach_pdf !== false),
              }), STEP_WAIT_MS);
              if (newItems === TIMED_OUT) {
                // The item is usually saved within seconds; only the end of the import is not reported.
                item = await findExisting(libraryID, ident);
                if (!item) throw new Error(`lookup not finished after ${STEP_WAIT_MS / 1000} s; search for the item before trying again`);
                await item.loadAllData();
                slow = true;
              } else {
                if (!newItems || !newItems.length) throw new Error("lookup returned nothing");
                item = newItems[0];
              }
              status = "added";
            }
            if (col && !item.inCollection(col.id)) item.addToCollection(col.id);
            await addTags(item, a.tags);
            await item.saveTx();
            const r = { identifier: label, status, ...summarize(item) };
            if (status === "added") {
              const dups = await sameTitleItems(item);
              if (dups.length) {
                r.possibleDuplicates = dups;
                r.note = "Items with the same title were already in the library; the user can merge them in Zotero's Duplicate Items view.";
              }
            }
            if (col) r.collection = collectionPath(col);
            if (a.attach_pdf !== false) {
              if (slow && !hasFileAttachment(item)) {
                r.pdf = "Zotero is still fetching files for this item; check with get_item or run find_pdf later";
              } else r.pdf = await tryAttachPDF(item);
            }
            results.push(r);
          } catch (e) {
            results.push({ identifier: label, status: "failed", error: String(e.message || e) });
          }
        }
        for (const p of unrecognised) {
          results.push({ identifier: p, status: "failed", error: "not a recognised DOI/arXiv/ISBN/PMID" });
        }
        return results;
      },
    },
    {
      name: "add_item",
      title: "Add item from metadata",
      description:
        "Create an item from metadata when there is no DOI/arXiv/ISBN/PMID (otherwise use add_by_identifier). " +
        "fields uses Zotero field names: title, date, publicationTitle, volume, issue, pages, DOI, url, " +
        "abstractNote, publisher, place, conferenceName, institution, language, extra… " +
        "creators: ['First Last', 'Last, First'] or [{firstName,lastName,creatorType}].",
      annotations: ADD,
      write: true,
      inputSchema: {
        type: "object",
        required: ["fields"],
        properties: {
          item_type: {
            type: "string", default: "journalArticle",
            description: "journalArticle, preprint, conferencePaper, book, bookSection, thesis, report, webpage, patent, dataset, …",
          },
          fields: { type: "object", additionalProperties: { type: "string" } },
          creators: { type: "array", items: {} },
          collection: { type: "string" },
          tags: { type: "array", items: { type: "string" } },
          url_attachment: { type: "boolean", default: false, description: "Also save fields.url as a link attachment" },
          ...LIB,
        },
      },
      async run(a) {
        const libraryID = getLibraryID(a);
        assertEditable(libraryID);
        const typeName = a.item_type || "journalArticle";
        const typeID = Zotero.ItemTypes.getID(typeName);
        if (!typeID) throw new Error("Unknown item type: " + typeName);
        const fields = a.fields || {};
        if (fields.DOI) {
          const existing = await findExisting(libraryID, { DOI: Zotero.Utilities.cleanDOI(fields.DOI) || fields.DOI });
          if (existing) {
            return { status: "existing", note: "An item with this DOI already exists", ...summarize(existing) };
          }
        }
        const item = new Zotero.Item(typeName);
        item.libraryID = libraryID;
        const skipped = setFields(item, fields);
        parseCreators(item, a.creators);
        await addTags(item, a.tags);
        const col = await resolveCollection(libraryID, a.collection, true);
        if (col) item.addToCollection(col.id);
        await item.saveTx();
        if (a.url_attachment && fields.url) {
          await Zotero.Attachments.linkFromURL({ url: fields.url, parentItemID: item.id, title: "Link" });
        }
        const r = { status: "added", ...summarize(item) };
        if (col) r.collection = collectionPath(col);
        if (skipped.length) r.skippedFields = skipped;
        const dups = await sameTitleItems(item);
        if (dups.length) r.possibleDuplicates = dups;
        return r;
      },
    },
    {
      name: "update_item",
      title: "Update item",
      description:
        "Change fields of an existing item and/or add or remove tags. Only the fields given are changed.",
      annotations: CHANGE,
      write: true,
      inputSchema: {
        type: "object",
        required: ["key"],
        properties: {
          key: { type: "string" },
          fields: { type: "object", additionalProperties: { type: "string" } },
          add_tags: { type: "array", items: { type: "string" } },
          remove_tags: { type: "array", items: { type: "string" } },
          ...LIB,
        },
      },
      async run(a) {
        const item = await getItemByKey(getLibraryID(a), a.key);
        assertEditable(item.libraryID);
        const skipped = setFields(item, a.fields);
        await addTags(item, a.add_tags);
        for (const t of a.remove_tags || []) item.removeTag(t);
        await item.saveTx();
        return { status: "updated", ...summarize(item), tags: item.getTags().map((t) => t.tag), skippedFields: skipped.length ? skipped : undefined };
      },
    },
    {
      name: "add_note",
      title: "Add note",
      description:
        "Add a note (Markdown or HTML) to an item, or a standalone note in a collection. " +
        "Good for saving summaries, reading notes or literature-review drafts.",
      annotations: ADD,
      write: true,
      inputSchema: {
        type: "object",
        required: ["content"],
        properties: {
          content: { type: "string", description: "Markdown (or HTML starting with '<')" },
          title: { type: "string", description: "Optional heading for the note" },
          parent_key: { type: "string", description: "Item to attach the note to; omit for standalone" },
          collection: { type: "string", description: "For standalone notes" },
          tags: { type: "array", items: { type: "string" } },
          ...LIB,
        },
      },
      async run(a) {
        let libraryID = getLibraryID(a);
        const note = new Zotero.Item("note");
        if (a.parent_key) {
          const parent = await getItemByKey(libraryID, a.parent_key);
          if (!parent.isRegularItem()) throw new Error("Notes can only be attached to regular items");
          libraryID = parent.libraryID;
          note.parentID = parent.id;
        }
        assertEditable(libraryID);
        note.libraryID = libraryID;
        note.setNote(noteHTML(a.content, a.title));
        await addTags(note, a.tags);
        if (!a.parent_key && a.collection) {
          const col = await resolveCollection(libraryID, a.collection, true);
          note.addToCollection(col.id);
        }
        await note.saveTx();
        return { status: "added", key: note.key, parent: a.parent_key || null, zoteroLink: selectURI(note) };
      },
    },
    {
      name: "create_collection",
      title: "Create collection",
      description: "Create a collection. Use a path like 'Projects/Thesis/Ch2' to create nested ones.",
      annotations: ADD_ONCE,
      write: true,
      inputSchema: {
        type: "object",
        required: ["name"],
        properties: { name: { type: "string" }, ...LIB },
      },
      async run(a) {
        const libraryID = getLibraryID(a);
        assertEditable(libraryID);
        const col = await resolveCollection(libraryID, a.name, true);
        return { key: col.key, path: collectionPath(col) };
      },
    },
    {
      name: "add_to_collection",
      title: "File items into collection",
      description: "Add existing items to a collection (created if missing). Items stay in their other collections.",
      annotations: ADD_ONCE,
      write: true,
      inputSchema: {
        type: "object",
        required: ["keys", "collection"],
        properties: {
          keys: { type: "array", items: { type: "string" } },
          collection: { type: "string" },
          ...LIB,
        },
      },
      async run(a) {
        const libraryID = getLibraryID(a);
        assertEditable(libraryID);
        const col = await resolveCollection(libraryID, a.collection, true);
        const done = [];
        for (const k of a.keys || []) {
          const item = await getItemByKey(libraryID, k);
          if (!item.isTopLevelItem()) continue;
          item.addToCollection(col.id);
          await item.saveTx();
          done.push(item.key);
        }
        return { collection: collectionPath(col), added: done };
      },
    },
    {
      name: "find_pdf",
      title: "Find open-access PDF",
      description: "Ask Zotero to find and attach an open-access PDF for existing items (via DOI / Unpaywall / URL).",
      annotations: ADD_ONLINE,
      write: true,
      inputSchema: {
        type: "object",
        required: ["keys"],
        properties: { keys: { type: "array", items: { type: "string" } }, ...LIB },
      },
      async run(a) {
        const libraryID = getLibraryID(a);
        const out = [];
        for (const k of a.keys || []) {
          const item = await getItemByKey(libraryID, k);
          out.push({ key: item.key, title: field(item, "title"), result: await tryAttachPDF(item) });
        }
        return out;
      },
    },
    {
      name: "remove_from_collection",
      title: "Remove items from a collection",
      description:
        "Take items out of one collection (to move them, add_to_collection first, then this). " +
        "The items stay in the library and in their other collections; nothing is deleted.",
      annotations: CHANGE,
      write: true,
      inputSchema: {
        type: "object",
        required: ["keys", "collection"],
        properties: {
          keys: { type: "array", items: { type: "string" } },
          collection: { type: "string" },
          ...LIB,
        },
      },
      async run(a) {
        const libraryID = getLibraryID(a);
        assertEditable(libraryID);
        const col = await resolveCollection(libraryID, a.collection, false);
        const done = [];
        for (const k of a.keys || []) {
          const item = await getItemByKey(libraryID, k);
          if (!item.inCollection(col.id)) continue;
          item.removeFromCollection(col.id);
          await item.saveTx();
          done.push(item.key);
        }
        return { collection: collectionPath(col), removed: done };
      },
    },
    {
      name: "library_overview",
      title: "Library overview",
      description:
        "Statistics for organising a library: item counts by type, unfiled items, items without a PDF, " +
        "duplicate sets, retracted papers, collection tree with counts and the most used tags.",
      annotations: READ,
      inputSchema: { type: "object", properties: { top_tags: { type: "integer", default: 40 }, ...LIB } },
      async run(a) {
        const libraryID = getLibraryID(a);
        const s = new Zotero.Search();
        s.libraryID = libraryID;
        s.addCondition("deleted", "false");
        const items = (await Zotero.Items.getAsync(await s.search())).filter(vis)
          .filter((i) => i.isRegularItem() && i.isTopLevelItem());
        const byType = {};
        const tagCount = {};
        let noFile = 0;
        let unfiled = 0;
        for (const i of items) {
          byType[i.itemType] = (byType[i.itemType] || 0) + 1;
          if (!hasFileAttachment(i)) noFile++;
          if (!i.getCollections().length) unfiled++;
          for (const t of i.getTags()) tagCount[t.tag] = (tagCount[t.tag] || 0) + 1;
        }
        let duplicateSets = null;
        try {
          const dup = new Zotero.Duplicates(libraryID);
          const ds = await dup.getSearchObject();
          const ids = await ds.search();
          const seen = new Set();
          duplicateSets = 0;
          for (const id of ids) {
            if (seen.has(id)) continue;
            dup.getSetItemsByItemID(id).forEach((x) => seen.add(x));
            duplicateSets++;
          }
        } catch (e) { /* ignore */ }
        let retracted = null;
        try {
          const rs = new Zotero.Search();
          rs.libraryID = libraryID;
          rs.addCondition("retracted", "true");
          retracted = (await rs.search()).length;
        } catch (e) { /* ignore */ }
        return {
          totalItems: items.length,
          byType,
          unfiled,
          withoutPDF: noFile,
          duplicateSets,
          retracted,
          collections: Zotero.Collections.getByLibrary(libraryID, true).filter((c) => !c.deleted)
            .map((c) => `${collectionPath(c)} (${c.getChildItems(true, false).length})`).sort(),
          topTags: Object.entries(tagCount).sort((x, y) => y[1] - x[1]).slice(0, a.top_tags || 40)
            .map(([t, n]) => `${t} (${n})`),
        };
      },
    },
    {
      name: "find_duplicates",
      title: "Find duplicates",
      description:
        "List sets of duplicate items (Zotero's own duplicate detection). With mergeable: true the answer is " +
        "compact and sorted: `mergeable` holds sets that are safe to merge (same type and title, no conflicting " +
        "DOIs), each as [keep, other, …] with the oldest item first, ready for a merge operation in batch_plan; " +
        "`held` lists the rest with the reason. With advise: true each set says what it is and what to do: " +
        "relation is same (one paper saved twice), versions (DOIs differ: preprint and published, conference and " +
        "journal; not duplicates), title_variant (same DOI, titles written differently) or type_differs; keep is " +
        "the suggested item to keep (never one that only sits in a collection the guide hides, if another exists; " +
        "then the one with the user's highlights or notes, then with a file on this " +
        "computer, then in more collections, then the older) with why; each copy has safeToDrop (true only if it " +
        "has no notes or highlights and every file on it is also on the kept item) and onlyOnCopy (what would be " +
        "lost), and parked: true if it sits in a collection the user's guide hides (leave those to the user). " +
        "`pairs` lists copy/keep for every relation: same set, ready for the set_aside operation of batch_plan.",
      annotations: READ,
      inputSchema: {
        type: "object",
        properties: {
          mergeable: { type: "boolean", default: false },
          advise: { type: "boolean", default: false, description: "Say per set what it is, which item to keep and what each copy still holds" },
          limit: { type: "integer", default: 50, description: "Most sets to return (mergeable, advise: up to 1000)" },
          offset: { type: "integer", default: 0, description: "Sets to skip (advise)" },
          ...LIB,
        },
      },
      async run(a) {
        const libraryID = getLibraryID(a);
        const dup = new Zotero.Duplicates(libraryID);
        const ds = await dup.getSearchObject();
        const ids = await ds.search();
        const seen = new Set();
        const sets = [];
        const wide = a.mergeable || a.advise;
        const offset = a.advise ? Math.max(a.offset || 0, 0) : 0;
        const limit = (wide ? Math.min(a.limit || (a.advise ? 200 : 1000), 1000) : a.limit || 50) + offset;
        let moreSets = false;
        for (const id of ids) {
          if (seen.has(id)) continue;
          const set = dup.getSetItemsByItemID(id);
          set.forEach((x) => seen.add(x));
          const items = (await Zotero.Items.getAsync(set)).filter((i) => vis(i) && !i.deleted);
          if (items.length < 2) continue;
          if (sets.length >= limit) { moreSets = true; break; }
          sets.push(items);
        }
        if (a.advise) {
          const hiddenIDs = await hiddenCollectionIDs(libraryID);
          const info = async (i) => {
            const files = []; // { key, hash } of file attachments; hash null when the file is not on this computer
            let annotations = 0;
            let other = 0;
            const atts = i.isRegularItem() ? i.getAttachments().map((id) => Zotero.Items.get(id)).filter((x) => x && !x.deleted && vis(x)) : [];
            for (const t of atts) {
              if (!t.isFileAttachment()) { other++; continue; }
              let hash = null;
              try { hash = (await t.attachmentHash) || null; } catch (e) { /* not here */ }
              files.push({ key: t.key, hash });
              try { annotations += t.getAnnotations().length; } catch (e) { /* not loaded: counts as none */ }
            }
            const notes = i.isRegularItem() ? i.getNotes().map((id) => Zotero.Items.get(id)).filter((x) => x && !x.deleted && vis(x)).length : 0;
            const cols = i.getCollections();
            return {
              item: i, files, annotations, notes, other,
              local: files.filter((f) => f.hash).length,
              shown: cols.filter((c) => !hiddenIDs.has(c)).length,
              parked: cols.some((c) => hiddenIDs.has(c)) && !cols.some((c) => !hiddenIDs.has(c)),
            };
          };
          const out = [];
          const pairs = [];
          const tally = {};
          for (const items of sets.slice(offset)) {
            const list = [];
            for (const i of items) list.push(await info(i));
            const dois = new Set(items.map(doiOf).filter(Boolean));
            const titles = new Set(items.map((i) => normTitle(field(i, "title"))));
            const types = new Set(items.map((i) => i.itemTypeID));
            const relation = dois.size > 1 ? "versions" : types.size > 1 ? "type_differs" : titles.size > 1 ? "title_variant" : "same";
            tally[relation] = (tally[relation] || 0) + 1;
            // an item the user already put in a hidden collection (to delete, to merge) is never preferred
            const rank = (x) => [!x.parked, x.annotations > 0, x.notes > 0, x.local > 0, x.shown].map(Number);
            list.sort((x, y) => {
              const rx = rank(x), ry = rank(y);
              for (let k = 0; k < rx.length; k++) if (rx[k] !== ry[k]) return ry[k] - rx[k];
              return x.item.dateAdded < y.item.dateAdded ? -1 : 1;
            });
            const keep = list[0];
            const why = keep.annotations ? "has your highlights" : keep.notes ? "has notes"
              : keep.local && list.some((x) => !x.local) ? "has a file on this computer"
                : list.some((x) => x.shown !== keep.shown) ? "is in more collections" : "is the oldest";
            const haveHashes = new Set(keep.files.map((f) => f.hash).filter(Boolean));
            const copies = list.slice(1).map((x) => {
              const unknown = x.files.filter((f) => !f.hash).length;
              const extra = x.files.filter((f) => f.hash && !haveHashes.has(f.hash)).length;
              const only = {};
              if (extra) only.files = extra;
              if (unknown) only.filesNotOnThisComputer = unknown;
              if (x.other) only.links = x.other;
              if (x.notes) only.notes = x.notes;
              if (x.annotations) only.highlights = x.annotations;
              const safe = !extra && !unknown && !x.notes && !x.annotations;
              if (relation === "same" && !x.parked) pairs.push({ copy: x.item.key, keep: keep.item.key });
              return {
                key: x.item.key, safeToDrop: safe, onlyOnCopy: Object.keys(only).length ? only : undefined,
                parked: x.parked || undefined,
              };
            });
            out.push({
              relation, title: field(keep.item, "title").slice(0, 70), keep: keep.item.key, why, copies,
              dois: dois.size > 1 ? [...dois] : undefined,
            });
          }
          return {
            sets: out.length, relations: tally, moreSets: moreSets || undefined, results: out, pairs,
            note: "Only relation: same is one paper saved twice. For those, batch_plan set_aside with `pairs` moves what " +
              "only the copy has to the kept item and puts the copy in the collection you name; deleting is the user's " +
              "step. Do not touch parked copies or the other relations without asking. A merged or deleted copy's key " +
              "stops working: check which keys the user's own files cite.",
          };
        }
        if (!a.mergeable) {
          return {
            duplicateSets: sets.length,
            sets: sets.map((items) => items.map((i) => ({
              key: i.key, title: field(i, "title"), year: year(i), dateAdded: i.dateAdded,
              attachments: i.isRegularItem() ? i.getAttachments().length : 0,
            }))),
          };
        }
        const mergeable = [];
        const held = [];
        for (const items of sets) {
          items.sort((x, y) => (x.dateAdded < y.dateAdded ? -1 : 1));
          const why = mergeProblem(items[0], items.slice(1));
          if (why) held.push({ keys: items.map((i) => i.key), why, title: field(items[0], "title").slice(0, 70) });
          else mergeable.push(items.map((i) => i.key));
        }
        return {
          mergeable, held,
          note: "The first key of each set is kept; put another key first to keep that one. Check with the user " +
            "which keys their own files cite before merging: a merged copy's key stops working.",
        };
      },
    },
    {
      name: "query",
      title: "Query the library with SQL",
      description:
        "Run one read-only SQL SELECT (SQLite) over a copy of the library, for counting, comparing and screening " +
        "many items in one call: the answer is a compact table. The SQL never touches Zotero's own database. " +
        "Items tagged no-agent and the trash are not in the copy. Full text is not included (use read_items). " +
        "Whether files are on this computer is checked when the copy is made (it is remade after library changes, " +
        "at the latest every 10 minutes).\n" +
        Zotero.ClaudeBridgeSnapshot.HELP,
      annotations: READ,
      inputSchema: {
        type: "object",
        required: ["sql"],
        properties: {
          sql: { type: "string", description: "One SELECT statement (WITH … SELECT is fine)" },
          limit: {
            type: "integer", default: 200,
            description: "Most rows to return, up to 5000. An answer also holds at most 180,000 characters: " +
              "a longer result is cut at a whole row and its first line says so and how to get the rest",
          },
          max_cell: { type: "integer", default: 300, description: "Cut each value to this many characters" },
        },
      },
      async run(a) {
        const limit = Math.min(Math.max(a.limit || 200, 1), 5000);
        const r = await runQuery(a.sql, limit);
        const maxCell = Math.max(a.max_cell || 300, 10);
        const text = SNAP.format(r.columns, r.rows, { maxCell, more: r.more });
        if (text.length <= QUERY_MAX_TEXT) return text;
        // too long for one answer: return whole rows only, and say so in the first line
        const lines = text.split("\n");
        let size = lines[0].length + 400;
        let n = 0;
        while (n < r.rows.length && size + lines[n + 1].length + 1 <= QUERY_MAX_TEXT) size += lines[++n].length + 1;
        return `(CUT: only the first ${n} of ${r.rows.length}${r.more ? "+" : ""} rows are below, because an answer holds ` +
          `at most ${QUERY_MAX_TEXT} characters. Get the next rows by adding LIMIT ${n} OFFSET ${n} to the SQL, ` +
          "or select fewer columns, or lower max_cell.)\n" +
          lines.slice(0, n + 1).join("\n") + `\n(${n} rows; more exist)`;
      },
    },
    {
      name: "batch_plan",
      title: "Plan many changes at once",
      description:
        "Prepare many changes in one call. Nothing is changed: the answer says exactly what would change and gives " +
        "a plan_id. Show the user the summary, then apply with batch_apply_additions (plans that only add tags or " +
        "collection memberships) or batch_apply_changes (anything else). Operations, each on `keys` or on the " +
        "items a `select` SQL query returns (see query; column `key`):\n" +
        '  {"op":"add_tags","keys":[…],"tags":[…]}   {"op":"remove_tags","select":"SELECT key FROM …","tags":[…]}\n' +
        '  {"op":"add_to_collection","keys":[…],"collection":"key or path"} (path is created if missing)\n' +
        '  {"op":"remove_from_collection","keys":[…],"collection":"…"}\n' +
        '  {"op":"set_fields","items":[{"key":"…","fields":{"title":"…"}}]}\n' +
        '  {"op":"move_children","from":"COPY","to":"KEEP"}  or "moves":[{"from":…,"to":…},…]: moves the attachments ' +
        '(with their highlights) and notes of one item to another, e.g. before a duplicate is removed; "what":["attachments"] ' +
        'or ["notes"] limits it. A file the target already has (same content) stays where it is. Nothing is deleted.\n' +
        '  {"op":"set_aside","pairs":[{"copy":"…","keep":"…"},…],"to":"collection"}: puts duplicate copies away without ' +
        'losing anything, in one step: the kept item joins the copy\'s collections (not ones the guide hides) and takes ' +
        'over its attachments and notes (a file it already has stays on the copy), and the copy is left in the "to" ' +
        'collection only. Pairs come from find_duplicates advise: true. Nothing is deleted.\n' +
        '  {"op":"merge","sets":[["KEEP","OTHER",…],…]}  (from find_duplicates mergeable: true; copies go to the trash)\n' +
        "Nothing is ever deleted for good. A plan lasts 60 minutes.",
      annotations: READ,
      inputSchema: {
        type: "object",
        required: ["operations"],
        properties: { operations: { type: "array", items: { type: "object" } } },
      },
      async run(a) {
        const plan = await makePlan(a);
        if (!plan.actions.length) {
          return { changes: 0, summary: plan.summary, warnings: plan.warnings.slice(0, 30), note: "Nothing to change." };
        }
        plan.id = "plan-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6);
        plan.created = Date.now();
        for (const [k, p] of plans) if (Date.now() - p.created > 3600000) plans.delete(k);
        plans.set(plan.id, plan);
        const merges = plan.actions.filter((x) => x.k === "merge").length;
        return {
          plan_id: plan.id,
          changes: plan.actions.length,
          kind: plan.level === "add" ? "additions only" : "changes existing data",
          apply_with: plan.level === "add" ? "batch_apply_additions" : "batch_apply_changes",
          summary: plan.summary,
          warnings: plan.warnings.slice(0, 30),
          moreWarnings: Math.max(0, plan.warnings.length - 30) || undefined,
          note: merges
            ? "Merging moves the copies to Zotero's trash and cannot be undone with batch_undo (restore from the " +
              "trash or the backup). Get the user's OK on this plan first."
            : plan.level === "add" ? "Can be undone with batch_undo." : "Get the user's OK first. Can be undone with batch_undo.",
        };
      },
    },
    ...[["batch_apply_additions", "Apply a plan that only adds",
      "Apply a plan from batch_plan that only adds tags or collection memberships. Refuses any other plan. " +
      "All in one step, undoable with batch_undo.", ADD_ONCE],
    ["batch_apply_changes", "Apply a plan that changes data",
      "Apply any plan from batch_plan, including ones that remove tags, take items out of collections, change " +
      "fields, move attachments and notes to another item or merge duplicates. The database is backed up first and the run is logged; everything except " +
      "merges can be undone with batch_undo (merged copies go to Zotero's trash). Only after the user agreed to " +
      "the plan.", CHANGE]].map(([name, title, description, annotations]) => ({
      name, title, description, annotations,
      write: true,
      inputSchema: { type: "object", required: ["plan_id"], properties: { plan_id: { type: "string" } } },
      async run(a) {
        batchOn();
        const plan = plans.get(String(a.plan_id || ""));
        if (!plan) throw new Error("Unknown or expired plan_id. Make the plan again with batch_plan.");
        if (Date.now() - plan.created > 3600000) {
          plans.delete(plan.id);
          throw new Error("This plan is older than 60 minutes. Make it again with batch_plan.");
        }
        if (name === "batch_apply_additions" && plan.level !== "add") {
          throw new Error("This plan changes existing data. Use batch_apply_changes, after the user agreed.");
        }
        assertEditable(plan.libraryID);
        plans.delete(plan.id);
        // The journal exists before anything changes, so a run that is cut short can still be undone
        const journal = {
          id: plan.id, applied: new Date().toISOString(), libraryID: plan.libraryID, state: "applying",
          planned: plan.actions.filter((x) => x.k !== "merge"), done: [],
        };
        const file = pu().join(journalDir(), plan.id + ".json");
        const write = () => Zotero.File.putContentsAsync(file, JSON.stringify(journal));
        await io().makeDirectory(journalDir(), { createAncestors: true, ignoreExisting: true });
        await write();
        let r;
        try {
          r = await applyPlan(plan, async (done) => {
            journal.done = done.slice();
            await write();
          });
        } catch (e) {
          journal.state = "failed";
          journal.error = String(e && e.message || e).slice(0, 300);
          await write().catch(() => {});
          const n = journal.done.length;
          throw new Error(journal.error + (n
            ? ` (${n} changes were made before this; undo them with batch_undo and plan_id ${plan.id})`
            : " (nothing was changed)"));
        }
        journal.state = "applied";
        journal.done = r.done;
        delete journal.planned;
        await write();
        const count = (k) => r.done.filter((x) => x.k === k).length;
        return {
          applied: r.done.length,
          tagsAdded: count("tag+") || undefined, tagsRemoved: count("tag-") || undefined,
          addedToCollections: count("col+") || undefined, removedFromCollections: count("col-") || undefined,
          fieldsChanged: count("field") || undefined, childrenMoved: count("child") || undefined,
          setsMerged: r.merged || undefined,
          skipped: r.skipped.slice(0, 30), moreSkipped: Math.max(0, r.skipped.length - 30) || undefined,
          notes: r.notes,
          undo: r.done.some((x) => x.k !== "merge") ? `batch_undo with plan_id ${plan.id}` : undefined,
        };
      },
    })),
    {
      name: "batch_undo",
      title: "Undo an applied batch",
      description:
        "Undo what a batch_apply call did, by its plan_id: tags, collection memberships and field values go back " +
        "to what they were, unless they were changed again since. Merges are not undone (restore the copies from " +
        "Zotero's trash).",
      annotations: CHANGE,
      write: true,
      inputSchema: { type: "object", required: ["plan_id"], properties: { plan_id: { type: "string" } } },
      async run(a) {
        batchOn();
        const id = String(a.plan_id || "");
        if (!/^plan-[a-z0-9-]+$/.test(id)) throw new Error("Not a plan_id");
        const file = pu().join(journalDir(), id + ".json");
        if (!(await io().exists(file))) throw new Error("No applied batch with this plan_id");
        const journal = JSON.parse(await Zotero.File.getContentsAsync(file));
        if (journal.undone) throw new Error("This batch was already undone on " + journal.undone);
        const r = await undoJournal(journal);
        // "undone" only when nothing was left behind; otherwise the call may be repeated later
        if (r.kept.length) journal.partlyUndone = new Date().toISOString();
        else journal.undone = new Date().toISOString();
        await Zotero.File.putContentsAsync(file, JSON.stringify(journal));
        const merges = (journal.done || []).filter((x) => x.k === "merge").length;
        return {
          undone: r.undone,
          leftAsIs: r.kept.slice(0, 30),
          moreLeftAsIs: Math.max(0, r.kept.length - 30) || undefined,
          complete: !r.kept.length,
          note: r.kept.length
            ? "Some steps were left as they are (see leftAsIs). batch_undo may be called again for them."
            : journal.state === "applying" ? "This run had not reported back; what it was found to have changed was undone." : undefined,
          mergesNotUndone: merges || undefined,
        };
      },
    },
    {
      name: "export_markdown",
      title: "Export to local Markdown knowledge base",
      description:
        "Write items to a local folder as Markdown files (YAML front matter, metadata, abstract, notes, " +
        "PDF annotations and, optionally, the full text of PDFs/EPUBs/web snapshots). Image attachments " +
        "(screenshots, figures) are copied to <folder>/assets and linked, and <folder>/index.md lists the items. " +
        "Existing files are kept and reported as 'exists'; with overwrite: true they are refreshed and the old " +
        "version is moved to <folder>/.previous/. Nothing is written outside the folder. Returns every file written. " +
        "Use this instead of get_fulltext when the content should stay available on disk, and to save tokens: " +
        "the text goes straight to disk and only a file list comes back. Choose items with keys, a collection, " +
        "or a search query.",
      annotations: ADD_ONCE,
      inputSchema: {
        type: "object",
        required: ["folder"],
        properties: {
          folder: { type: "string", description: "Absolute path of the output folder (created if missing)" },
          keys: { type: "array", items: { type: "string" } },
          collection: { type: "string", description: "Export a whole collection (with subcollections)" },
          query: { type: "string", description: "Export the results of an 'everything' search" },
          include_fulltext: { type: "boolean", default: true },
          max_chars_per_item: { type: "integer", default: 400000 },
          overwrite: { type: "boolean", default: false, description: "Refresh files that already exist (old versions are kept)" },
          limit: { type: "integer", default: 200 },
          ...LIB,
        },
      },
      async run(a) {
        const libraryID = getLibraryID(a);
        const kit = pathKit(homeDir());
        const folder = kit.norm(a.folder);
        if (!kit.abs(folder)) throw new Error("folder must be an absolute path");
        if (/^\/(System|usr|bin|sbin|etc|private\/etc|Library)(\/|$)/.test(folder) ||
            /^[A-Za-z]:\\(Windows|Program Files( \(x86\))?|ProgramData)(\\|$)/i.test(folder)) {
          throw new Error("Refusing to write into a system folder");
        }
        // collect items
        let items = [];
        for (const k of a.keys || []) items.push(await getItemByKey(libraryID, k));
        if (a.collection) {
          const col = await resolveCollection(libraryID, a.collection, false);
          let ids = col.getChildItems(true, false);
          for (const sub of col.getDescendents(false, "collection")) {
            ids = ids.concat(Zotero.Collections.get(sub.id).getChildItems(true, false));
          }
          items = items.concat(await Zotero.Items.getAsync([...new Set(ids)]));
        }
        if (a.query) {
          const s = new Zotero.Search();
          s.libraryID = libraryID;
          s.addCondition("quicksearch-everything", "contains", a.query);
          s.addCondition("deleted", "false");
          items = items.concat(await Zotero.Items.getAsync(await s.search()));
        }
        items = toTopLevel(items).slice(0, a.limit || 200);
        if (!items.length) throw new Error("Nothing to export: give keys, a collection or a query");

        await io().makeDirectory(folder, { createAncestors: true, ignoreExisting: true });
        const assetsDir = pu().join(folder, "assets");
        const previousDir = pu().join(folder, ".previous", new Date().toISOString().replace(/[:.]/g, "-"));
        const keepOld = async (file) => {
          await io().makeDirectory(previousDir, { createAncestors: true, ignoreExisting: true });
          await io().move(file, pu().join(previousDir, pu().filename(file)));
        };
        const files = [];
        const lines = new Map(); // key -> index line
        for (const item of items) {
          await item.loadAllData();
          const name = markdownFileName(item);
          const file = pu().join(folder, name);
          lines.set(item.key, `- [${field(item, "title") || item.key}](${name}) — ` +
            `${creatorNames(item, 3).join("; ")} ${year(item)} \`${item.key}\``);
          const exists = await io().exists(file);
          if (exists && !a.overwrite) {
            files.push({ key: item.key, file, status: "exists" });
            continue;
          }
          const md = await itemToMarkdown(item, {
            fulltext: a.include_fulltext !== false,
            maxChars: a.max_chars_per_item || 400000,
            assetsDir,
          });
          let status = "written";
          if (exists) {
            if ((await Zotero.File.getContentsAsync(file)) === md.text) {
              files.push({ key: item.key, file, status: "unchanged" });
              continue;
            }
            await keepOld(file);
            status = "refreshed";
          }
          await Zotero.File.putContentsAsync(file, md.text);
          files.push({ key: item.key, file, status, chars: md.text.length, fulltext: md.hasFullText, images: md.images });
        }

        // The index grows with each export. An index.md that is not ours is left alone.
        let indexFile = pu().join(folder, "index.md");
        const header = "# Zotero export";
        let old = (await io().exists(indexFile)) ? await Zotero.File.getContentsAsync(indexFile) : "";
        if (old && !old.startsWith(header)) {
          indexFile = pu().join(folder, "zotero-index.md");
          old = (await io().exists(indexFile)) ? await Zotero.File.getContentsAsync(indexFile) : "";
        }
        const kept = old.split("\n").filter((l) => {
          const m = l.match(/^- .*`([A-Z0-9]{8})`\s*$/);
          return m && !lines.has(m[1]);
        });
        await Zotero.File.putContentsAsync(indexFile,
          [header, "", `Updated ${new Date().toISOString()} from Zotero`, "", ...kept, ...lines.values()].join("\n") + "\n");

        const count = (x) => files.filter((f) => f.status === x).length;
        const summary = {
          folder, written: count("written"), refreshed: count("refreshed"),
          unchanged: count("unchanged"), exists: count("exists"), index: indexFile, files,
        };
        if (summary.refreshed) summary.previousVersions = previousDir;
        if (summary.exists) summary.note = "Files that already existed were kept. Pass overwrite: true to refresh them.";
        return summary;
      },
    },
    {
      name: "save_webpage",
      title: "Save web page with snapshot",
      description:
        "Save a web page to Zotero the way the browser connector does: load it in a hidden browser, " +
        "run Zotero's site translators (journal/publisher/news pages get full metadata, e.g. a journal " +
        "article instead of a web page) and store a full HTML snapshot (or the PDF, for PDF URLs). The " +
        "snapshot is indexed, so it is searchable and readable with get_fulltext / export_markdown. " +
        "If the URL is already in the library, a new dated snapshot is added to that item instead of " +
        "creating a duplicate. With parent_key, the snapshot is attached to that existing item.",
      annotations: hints(false, false, false, true),
      write: true,
      inputSchema: {
        type: "object",
        required: ["url"],
        properties: {
          url: { type: "string", description: "http(s) URL of the page" },
          collection: { type: "string", description: "Collection key, name or path (created if missing)" },
          tags: { type: "array", items: { type: "string" } },
          title: { type: "string", description: "Override the page title" },
          parent_key: { type: "string", description: "Attach the snapshot to this existing item instead" },
          use_translators: { type: "boolean", default: true, description: "Try Zotero's site translators for metadata" },
          ...LIB,
        },
      },
      async run(a) {
        let libraryID = getLibraryID(a);
        const url = String(a.url || "").trim();
        if (!/^https?:\/\/\S+$/i.test(url)) throw new Error("url must be an http(s) URL");
        const stamp = new Date().toISOString().slice(0, 10);
        const cu = typeof ChromeUtils !== "undefined" ? ChromeUtils : Zotero.getMainWindow().ChromeUtils;
        const { HiddenBrowser } = cu.importESModule("chrome://zotero/content/HiddenBrowser.mjs");

        let parent = null;
        if (a.parent_key) {
          parent = await getItemByKey(libraryID, a.parent_key);
          if (!parent.isRegularItem()) throw new Error("parent_key must be a regular item");
          libraryID = parent.libraryID;
        }
        assertEditable(libraryID);
        const col = parent ? null : await resolveCollection(libraryID, a.collection, true);

        // A DOI or arXiv ID in the URL (doi.org/…, arxiv.org/abs|pdf/…, publisher URLs with /doi/…)
        // identifies the work even when a saved copy has a different URL.
        const idText = url
          .replace(/^https?:\/\/(dx\.)?doi\.org\//i, "")
          .replace(/^https?:\/\/(www\.)?arxiv\.org\/(abs|pdf)\/([^\s?#]+?)(v\d+)?(\.pdf)?$/i, "arXiv:$3")
          .replace(/^https?:\/\/[^/]+\/(?:.*\/)?doi\/(?:abs\/|full\/|pdf\/)?(10\.\d{4,}\/[^?#]+)$/i, "$1");
        let urlIdents = [];
        if (idText !== url) {
          try {
            urlIdents = Zotero.Utilities.extractIdentifiers(decodeURIComponent(idText));
          } catch (e) { /* ignore */ }
        }

        // Same URL or same work already saved? Then refresh it with a new snapshot instead of duplicating.
        let existing = null;
        if (!parent) {
          const s = new Zotero.Search();
          s.libraryID = libraryID;
          s.addCondition("url", "is", url);
          s.addCondition("deleted", "false");
          existing = toTopLevel(await Zotero.Items.getAsync(await s.search())).find((i) => i.isRegularItem()) || null;
          for (const ident of urlIdents) {
            if (existing) break;
            existing = await findExisting(libraryID, ident);
          }
        }

        let item = parent || existing;
        const status = parent ? "snapshot added to item" : existing ? "existing item, new snapshot added" : "added";
        let method = item ? "snapshot" : null;
        let created = false; // an item made by this call is removed again if saving fails
        let isPDF = /\.pdf($|[?#])/i.test(url) || /arxiv\.org\/pdf\//i.test(url);
        const browser = new HiddenBrowser({ docShell: { allowImages: true } });
        try {
          // A new work with a DOI/arXiv ID: get the metadata by identifier, as add_by_identifier does.
          if (!item && urlIdents.length && a.use_translators !== false) {
            try {
              const tr = new Zotero.Translate.Search();
              tr.setIdentifier(urlIdents[0]);
              const translators = await tr.getTranslators();
              if (translators.length) {
                tr.setTranslator(translators);
                const items = await tr.translate({ libraryID, collections: col ? [col.id] : false, saveAttachments: true });
                if (items && items.length) {
                  item = items[0];
                  created = true;
                  method = "identifier: " + Object.entries(urlIdents[0]).map(([k, v]) => `${k} ${v}`).join("");
                }
              }
            } catch (e) {
              Zotero.debug("[Claude Bridge] identifier lookup failed, using the page: " + e);
            }
          }

          if (!isPDF) {
            await browser.load(url, { requireSuccessfulStatus: true });
            isPDF = Zotero.Attachments.isPDFJSBrowser(browser) || browser.documentContentType === "application/pdf";
          }

          if (!item && !isPDF && a.use_translators !== false) {
            const { RemoteTranslate } = cu.importESModule("chrome://zotero/content/RemoteTranslate.mjs");
            const tr = new RemoteTranslate();
            try {
              await tr.setBrowser(browser);
              const translators = await tr.detect();
              if (translators && translators.length) {
                const items = await tr.translate({
                  libraryID,
                  collections: col ? [col.id] : false,
                  saveAttachments: true,
                });
                if (items && items.length) {
                  item = items[0];
                  created = true;
                  method = "translator: " + translators[0].label;
                }
              }
            } catch (e) {
              Zotero.debug("[Claude Bridge] translation failed, saving as web page: " + e);
            } finally {
              tr.dispose();
            }
          }

          if (!item) {
            item = new Zotero.Item("webpage");
            item.libraryID = libraryID;
            let title = a.title || (!isPDF && browser.contentTitle) || "";
            if (!title) {
              try {
                title = decodeURIComponent(new URL(url).pathname.split("/").filter(Boolean).pop() || url);
              } catch (e) {
                title = url;
              }
            }
            item.setField("title", title);
            item.setField("url", url);
            item.setField("accessDate", Zotero.Date.dateToSQL(new Date(), true));
            try {
              item.setField("websiteTitle", new URL(url).hostname.replace(/^www\./, ""));
            } catch (e) { /* ignore */ }
            if (col) item.addToCollection(col.id);
            await item.saveTx();
            created = true;
            method = isPDF ? "PDF" : "web page";
          } else if (a.title && created) {
            item.setField("title", a.title);
          }
          if (col && !item.inCollection(col.id)) item.addToCollection(col.id);
          await addTags(item, a.tags);
          await item.saveTx();

          // Make sure there is a fresh file for *this* save (translators may already have saved one)
          const since = Zotero.Date.dateToSQL(new Date(Date.now() - 10 * 60000), true);
          const fresh = () => item.getAttachments().map((id) => Zotero.Items.get(id))
            .filter((x) => x && !x.deleted && x.isFileAttachment() && x.dateAdded >= since);
          let att = created && method !== "web page" && method !== "PDF" ? fresh()[0] : null;
          if (!att && isPDF) {
            att = await Zotero.Attachments.importFromURL({
              libraryID,
              url,
              parentItemID: item.id,
              contentType: "application/pdf",
              title: created ? "PDF" : `PDF ${stamp}`,
            });
          } else if (!att) {
            att = await Zotero.Attachments.importFromDocument({
              libraryID,
              browser,
              parentItemID: item.id,
              title: `Snapshot ${stamp}`,
            });
          }

          let chars = 0;
          if (att) {
            try {
              chars = (await attachmentText(att, true)).length;
            } catch (e) { /* ignore */ }
          }
          const r = {
            status,
            method,
            ...summarize(item),
            url,
            snapshot: att ? { key: att.key, title: att.getField("title"), contentType: att.attachmentContentType, indexedChars: chars } : null,
          };
          if (col) r.collection = collectionPath(col);
          if (status === "added") {
            const dups = await sameTitleItems(item);
            if (dups.length) r.possibleDuplicates = dups;
          }
          return r;
        } catch (e) {
          // Roll back an item this call created, so a failed save leaves nothing half-made behind
          if (created && item && item.id) {
            try {
              await item.eraseTx();
            } catch (e2) { /* ignore */ }
          }
          throw e;
        } finally {
          browser.destroy();
        }
      },
    },
    {
      name: "get_job",
      title: "Result of a long-running call",
      description:
        "Calls that take longer than 45 s (big imports, many identifiers, large files) return " +
        "{status: 'running', job_id}. Call this with the job_id to get the result; it waits up to " +
        "wait_seconds (default 30) for the job to finish.",
      annotations: READ,
      inputSchema: {
        type: "object",
        required: ["job_id"],
        properties: {
          job_id: { type: "string" },
          wait_seconds: { type: "integer", default: 30, description: "0–40" },
        },
      },
      async run(a) {
        const job = jobs.get(String(a.job_id || ""));
        if (!job) throw new Error("Unknown or expired job_id: " + a.job_id);
        const deadline = Date.now() + Math.min(Math.max(a.wait_seconds ?? 30, 0), 40) * 1000;
        while (!job.done && Date.now() < deadline) await Zotero.Promise.delay(500);
        if (!job.done) {
          return { status: "running", job_id: a.job_id, tool: job.tool, started: job.started };
        }
        const text = (job.result.content || []).map((c) => c.text).join("\n");
        let result;
        try {
          result = JSON.parse(text);
        } catch (e) {
          result = text;
        }
        return { status: job.result.isError ? "failed" : "done", job_id: a.job_id, tool: job.tool, finished: job.finished, result };
      },
    },
    {
      name: "attach_file",
      title: "Attach local files to an item",
      description:
        "Attach local files (PDF, EPUB, or any other type) to an existing item. mode 'import' (default) stores " +
        "a copy in Zotero storage; 'link' links to the file where it is, without copying. Paths must be " +
        "absolute and inside the user's home folder. A file already attached to the same item (same size and " +
        "content) is reported as 'existing', not added again. Zotero indexes new files for full-text search " +
        "in the background. Large batches may return a job_id: use get_job.",
      annotations: ADD_ONCE,
      write: true,
      inputSchema: {
        type: "object",
        required: ["parent_key"],
        properties: {
          parent_key: { type: "string", description: "Key of the item to attach to (a regular item, e.g. a book)" },
          path: { type: "string", description: "Absolute path of one file" },
          paths: { type: "array", items: { type: "string" }, description: "Absolute paths of several files" },
          title: { type: "string", description: "Attachment title (single file only; default: file name)" },
          mode: { type: "string", enum: ["import", "link"], default: "import" },
          ...LIB,
        },
      },
      async run(a) {
        const parent = await getItemByKey(getLibraryID(a), a.parent_key);
        if (!parent.isRegularItem()) throw new Error("parent_key must be a regular item (not a note or attachment)");
        assertEditable(parent.libraryID);
        const mode = a.mode === "link" ? "link" : "import";
        const paths = [].concat(a.paths || [], a.path || []).map((p) => String(p).trim()).filter(Boolean);
        if (!paths.length) throw new Error("Give path or paths");
        const kit = pathKit(homeDir());

        // What is already attached: size -> [{key, path}]
        const existing = [];
        for (const id of parent.getAttachments()) {
          const att = Zotero.Items.get(id);
          if (!att || att.deleted || !att.isFileAttachment()) continue;
          const p = await att.getFilePathAsync();
          if (!p) continue;
          try {
            existing.push({ key: att.key, path: p, size: (await fileInfo(p)).size, att });
          } catch (e) { /* file missing */ }
        }

        const results = [];
        const added = [];
        for (const raw of paths) {
          const r = { path: raw };
          try {
            const given = kit.norm(raw);
            if (!kit.abs(given)) throw new Error("path must be absolute");
            const path = kit.norm(pu().normalize(given));
            if (!kit.inside(path)) {
              throw new Error("path must be inside the home folder " + kit.home);
            }
            if (!(await io().exists(path))) throw new Error("file not found");
            const info = await fileInfo(path);
            if (info.type !== "regular") throw new Error("not a regular file");
            r.size = info.size;

            const sameSize = existing.filter((e) => e.size === info.size);
            let dup = null;
            if (sameSize.length) {
              const hash = await md5(path);
              for (const e of sameSize) {
                if (e.path === path || (await md5(e.path)) === hash) {
                  dup = e;
                  break;
                }
              }
            }
            if (dup) {
              Object.assign(r, { status: "existing", key: dup.key, contentType: dup.att.attachmentContentType });
              results.push(r);
              continue;
            }

            const title = paths.length === 1 && a.title ? a.title
              : pu().filename(path).replace(/\.[^.]+$/, "");
            const att = mode === "link"
              ? await Zotero.Attachments.linkFromFile({ file: path, parentItemID: parent.id, title })
              : await Zotero.Attachments.importFromFile({ file: path, parentItemID: parent.id, title });
            existing.push({ key: att.key, path: await att.getFilePathAsync(), size: info.size, att });
            added.push(att);
            Object.assign(r, { status: "added", mode, key: att.key, title, contentType: att.attachmentContentType });
          } catch (e) {
            Object.assign(r, { status: "failed", error: String(e && e.message || e) });
          }
          results.push(r);
        }

        // Full-text: report what is already indexed, index the rest in the background
        for (const r of results) {
          if (r.status !== "added") continue;
          const att = added.find((x) => x.key === r.key);
          const cache = Zotero.FullText.getItemCacheFile(att);
          r.indexedChars = cache.exists() ? (await Zotero.File.getContentsAsync(cache.path)).length : "pending";
        }
        const toIndex = added.filter((att) => !Zotero.FullText.getItemCacheFile(att).exists()).map((att) => att.id);
        if (toIndex.length) {
          Zotero.FullText.indexItems(toIndex, { complete: true }).catch((e) => Zotero.debug("[Claude Bridge] index: " + e));
        }
        return {
          parent: { key: parent.key, title: field(parent, "title") },
          added: results.filter((r) => r.status === "added").length,
          existing: results.filter((r) => r.status === "existing").length,
          failed: results.filter((r) => r.status === "failed").length,
          files: results,
        };
      },
    },
    {
      name: "select_in_zotero",
      title: "Show item in Zotero",
      description: "Bring the Zotero window forward and select the given item so the user can look at it.",
      annotations: READ,
      inputSchema: {
        type: "object",
        required: ["key"],
        properties: { key: { type: "string" }, ...LIB },
      },
      async run(a) {
        const item = await getItemByKey(getLibraryID(a), a.key);
        const pane = getPane();
        if (!pane) throw new Error("Zotero main window is not open");
        await pane.selectItem(item.id);
        const win = Zotero.getMainWindow();
        if (win) win.focus();
        return "Selected " + (field(item, "title") || item.key);
      },
    },
  ];
}();
