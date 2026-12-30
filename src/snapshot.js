/*
 * Query snapshot for Claude Bridge.
 *
 * The `query` tool never runs SQL on Zotero's own database. Instead the visible part
 * of the library is copied into a small separate SQLite database with a simple schema,
 * and the SQL runs there. Nothing a query does can reach the real library.
 *
 * This file is pure JavaScript (no Zotero APIs), so it also runs under Node for tests:
 *   build(fetch, libraryID, hidden, noteText) -> { table: [[...row], ...] }
 * where fetch(sql, params) resolves to an array of row objects from Zotero's schema.
 */
var ClaudeBridgeSnapshot = (function () {
  const SCHEMA = [
    ["items",
      "key TEXT PRIMARY KEY, type TEXT, title TEXT, creators TEXT, year INTEGER, date TEXT, " +
      "publication TEXT, DOI TEXT, url TEXT, abstract TEXT, citationKey TEXT, dateAdded TEXT, " +
      "dateModified TEXT, pdfs INTEGER, notes INTEGER, collections INTEGER, pdfs_local INTEGER, pdf_state TEXT"],
    ["fields", "key TEXT, field TEXT, value TEXT"],
    ["creators", "key TEXT, pos INTEGER, last TEXT, first TEXT, role TEXT"],
    ["tags", "key TEXT, tag TEXT, auto INTEGER"],
    ["collections", "ckey TEXT PRIMARY KEY, name TEXT, path TEXT, parent TEXT"],
    ["item_collections", "key TEXT, ckey TEXT, path TEXT"],
    ["attachments", "akey TEXT PRIMARY KEY, key TEXT, title TEXT, contentType TEXT, linked INTEGER, filename TEXT, " +
      "fileState TEXT, syncState INTEGER"],
    ["notes", "nkey TEXT PRIMARY KEY, key TEXT, title TEXT, text TEXT"],
    ["annotations",
      "xkey TEXT PRIMARY KEY, akey TEXT, key TEXT, type TEXT, color TEXT, page TEXT, text TEXT, " +
      "comment TEXT, dateAdded TEXT"],
  ];
  const INDEXES = [
    "CREATE INDEX i_fields ON fields(key, field)",
    "CREATE INDEX i_creators ON creators(key)",
    "CREATE INDEX i_tags ON tags(key)",
    "CREATE INDEX i_tags2 ON tags(tag)",
    "CREATE INDEX i_ic ON item_collections(key)",
    "CREATE INDEX i_ic2 ON item_collections(ckey)",
    "CREATE INDEX i_att ON attachments(key)",
    "CREATE INDEX i_notes ON notes(key)",
    "CREATE INDEX i_ann ON annotations(key)",
  ];

  // Shown to the model by the query tool
  const HELP =
    "Tables (a copy of the library; top-level items only in `items`, trash and no-agent items left out):\n" +
    "  items(key, type, title, creators, year, date, publication, DOI, url, abstract, citationKey, dateAdded, " +
    "dateModified, pdfs, notes, collections, pdfs_local, pdf_state)\n" +
    "      -- creators = 'Last, First; …'; pdfs/notes/collections are counts. pdfs counts PDF attachment RECORDS, not files:\n" +
    "      -- pdfs_local = PDFs whose file is on THIS computer; pdf_state = best fileState among the item's PDFs ('' = no PDF record)\n" +
    "  fields(key, field, value)                 -- every Zotero field, e.g. volume, pages, extra, ISBN\n" +
    "  creators(key, pos, last, first, role)\n" +
    "  tags(key, tag, auto)                      -- auto = 1 for tags added by a translator\n" +
    "  collections(ckey, name, path, parent)     -- path like '20 Topics/Bonding'\n" +
    "  item_collections(key, ckey, path)\n" +
    "  attachments(akey, key, title, contentType, linked, filename, fileState, syncState)   -- key = parent item (or itself)\n" +
    "      -- fileState: local (file is on this computer) | to_download (not here; sync info says a copy exists to fetch) |\n" +
    "      --   no_remote_metadata (record only: not here and no sync info, e.g. not yet uploaded from another computer) |\n" +
    "      --   missing (linked file not found) | url (web link, no file). It describes this computer only: a file that is\n" +
    "      --   not local may still be on the user's other computer. syncState is Zotero's raw value (0, 3 = waiting to upload; 5 = conflict).\n" +
    "  notes(nkey, key, title, text)             -- plain text; key = parent item (or itself)\n" +
    "  annotations(xkey, akey, key, type, color, page, text, comment, dateAdded)\n" +
    "Examples:\n" +
    "  SELECT type, count(*) FROM items GROUP BY 1 ORDER BY 2 DESC\n" +
    "  SELECT key, year, title FROM items WHERE key IN (SELECT key FROM item_collections WHERE path LIKE 'A/%')\n" +
    "    AND key NOT IN (SELECT key FROM tags WHERE tag = 'm:TEM')\n" +
    "  SELECT pdf_state, count(*) FROM items WHERE type NOT IN ('note','attachment') GROUP BY 1   -- who really lacks a PDF\n" +
    "  SELECT lower(DOI) d, group_concat(key, ' ') FROM items WHERE DOI <> '' GROUP BY d HAVING count(*) > 1";

  const ANNOTATION_TYPES = { 1: "highlight", 2: "note", 3: "image", 4: "ink", 5: "underline", 6: "text" };
  const PUBLICATION_FIELDS = ["publicationTitle", "proceedingsTitle", "bookTitle", "websiteTitle",
    "repository", "university", "publisher"];

  function stripHTML(html) {
    return String(html || "")
      .replace(/<\s*br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|h[1-6]|li|blockquote|tr)>/gi, "\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&")
      .replace(/\n{3,}/g, "\n\n").trim();
  }

  // linkMode: 0 imported file, 1 imported URL, 2 linked file, 3 linked URL (4: embedded image)
  // hasLocal: true/false, or null when it was not checked
  function fileState(mode, hasLocal, syncState, hash, mtime) {
    if (mode === 3) return "url";
    if (hasLocal === null || hasLocal === undefined) return "";
    if (hasLocal) return "local";
    if (mode === 2) return "missing";
    if (syncState === 1 || syncState === 4 || hash || mtime) return "to_download";
    return "no_remote_metadata";
  }
  const STATE_RANK = ["local", "to_download", "no_remote_metadata", "missing", "url"];
  const better = (a, b) => {
    if (!a) return b;
    if (!b) return a;
    return STATE_RANK.indexOf(a) <= STATE_RANK.indexOf(b) ? a : b;
  };

  // localFiles: Set of attachment itemIDs whose file is on this computer (null = not checked)
  async function build(fetch, libraryID, hidden, noteText, localFiles) {
    hidden = hidden || new Set();
    noteText = noteText || stripHTML;
    localFiles = localFiles || null;
    const ok = (id) => !hidden.has(id);
    const out = {};
    for (const [name] of SCHEMA) out[name] = [];

    const itemRows = await fetch(
      "SELECT I.itemID AS id, I.key AS key, T.typeName AS type, I.dateAdded AS added, I.dateModified AS modified " +
      "FROM items I JOIN itemTypes T USING (itemTypeID) WHERE I.libraryID=? " +
      "AND I.itemID NOT IN (SELECT itemID FROM deletedItems)", [libraryID]);
    const byID = new Map();
    for (const r of itemRows) {
      if (ok(r.id)) byID.set(r.id, { id: r.id, key: r.key, type: r.type, added: r.added, modified: r.modified, f: {} });
    }

    const att = await fetch(
      "SELECT itemID AS id, parentItemID AS parent, linkMode AS mode, contentType AS ct, path AS path, " +
      "syncState AS sync, storageHash AS hash, storageModTime AS mtime FROM itemAttachments");
    const noteRows = await fetch("SELECT itemID AS id, parentItemID AS parent, note AS note, title AS title FROM itemNotes");
    const ann = await fetch(
      "SELECT A.itemID AS id, A.parentItemID AS parent, A.type AS type, A.text AS text, A.comment AS comment, " +
      "A.color AS color, A.pageLabel AS page FROM itemAnnotations A");
    const parentOf = new Map();
    for (const r of att) if (byID.has(r.id)) parentOf.set(r.id, r.parent || null);
    for (const r of noteRows) if (byID.has(r.id)) parentOf.set(r.id, r.parent || null);
    for (const r of ann) if (byID.has(r.id)) parentOf.set(r.id, r.parent);
    // an item whose parent is in the trash or hidden is left out too
    const alive = (id) => {
      for (let i = 0; i < 4 && id != null; i++) {
        if (!byID.has(id)) return false;
        if (!parentOf.has(id)) return true;
        id = parentOf.get(id);
        if (id === null) return true;
      }
      return id == null;
    };
    const topKey = (id) => {
      let cur = id;
      for (let i = 0; i < 4; i++) {
        const p = parentOf.get(cur);
        if (p == null) break;
        cur = p;
      }
      return byID.get(cur).key;
    };

    for (const r of await fetch(
      "SELECT D.itemID AS id, F.fieldName AS field, V.value AS value FROM itemData D " +
      "JOIN fields F USING (fieldID) JOIN itemDataValues V USING (valueID)")) {
      const it = byID.get(r.id);
      if (it) it.f[r.field] = r.value == null ? "" : String(r.value);
    }

    const creators = new Map();
    for (const r of await fetch(
      "SELECT IC.itemID AS id, IC.orderIndex AS pos, C.lastName AS last, C.firstName AS first, T.creatorType AS role " +
      "FROM itemCreators IC JOIN creators C USING (creatorID) JOIN creatorTypes T USING (creatorTypeID) " +
      "ORDER BY IC.itemID, IC.orderIndex")) {
      const it = byID.get(r.id);
      if (!it || !alive(r.id)) continue;
      out.creators.push([it.key, r.pos, r.last || "", r.first || "", r.role]);
      if (!creators.has(r.id)) creators.set(r.id, []);
      creators.get(r.id).push([r.last, r.first].filter(Boolean).join(", "));
    }

    for (const r of await fetch(
      "SELECT IT.itemID AS id, T.name AS tag, IT.type AS type FROM itemTags IT JOIN tags T USING (tagID)")) {
      const it = byID.get(r.id);
      if (it && alive(r.id)) out.tags.push([it.key, r.tag, r.type ? 1 : 0]);
    }

    // collections
    let colRows;
    try {
      colRows = await fetch(
        "SELECT collectionID AS id, key AS key, collectionName AS name, parentCollectionID AS parent FROM collections " +
        "WHERE libraryID=? AND collectionID NOT IN (SELECT collectionID FROM deletedCollections)", [libraryID]);
    } catch (e) {
      colRows = await fetch(
        "SELECT collectionID AS id, key AS key, collectionName AS name, parentCollectionID AS parent FROM collections " +
        "WHERE libraryID=?", [libraryID]);
    }
    const cols = new Map(colRows.map((r) => [r.id, r]));
    const pathOf = (r) => {
      const parts = [];
      for (let c = r, i = 0; c && i < 30; c = cols.get(c.parent), i++) parts.unshift(c.name);
      return parts.join("/");
    };
    const live = (r) => {
      for (let c = r, i = 0; c.parent != null && i < 30; i++) {
        c = cols.get(c.parent);
        if (!c) return false; // an ancestor is in the trash
      }
      return true;
    };
    const paths = new Map(); // rows from Zotero are read-only, so paths are kept here
    for (const r of colRows) {
      if (!live(r)) continue;
      paths.set(r.id, pathOf(r));
      out.collections.push([r.key, r.name, paths.get(r.id), r.parent != null ? cols.get(r.parent).key : null]);
    }
    const nCols = new Map();
    for (const r of await fetch("SELECT collectionID AS cid, itemID AS id FROM collectionItems")) {
      const it = byID.get(r.id);
      const c = cols.get(r.cid);
      if (!it || !c || !paths.has(r.cid) || !alive(r.id)) continue;
      out.item_collections.push([it.key, c.key, paths.get(r.cid)]);
      nCols.set(r.id, (nCols.get(r.id) || 0) + 1);
    }

    // children
    const nPDF = new Map();
    const nPDFLocal = new Map();
    const pdfState = new Map();
    const nNotes = new Map();
    const isChild = new Set();
    for (const r of att) {
      const it = byID.get(r.id);
      if (!it || !alive(r.id)) continue;
      const state = fileState(r.mode, localFiles ? localFiles.has(r.id) : null, r.sync, r.hash, r.mtime);
      // a top-level attachment counts for itself, as `pdfs` does
      const owner = r.parent || r.id;
      if (r.parent) isChild.add(r.id);
      if (r.parent ? r.ct === "application/pdf" : true) {
        if (r.parent) nPDF.set(owner, (nPDF.get(owner) || 0) + 1);
        if (state === "local") nPDFLocal.set(owner, (nPDFLocal.get(owner) || 0) + 1);
        pdfState.set(owner, better(pdfState.get(owner), state));
      }
      const path = String(r.path || "");
      out.attachments.push([it.key, topKey(r.id), it.f.title || "", r.ct || "", r.mode === 2 || r.mode === 3 ? 1 : 0,
        path.replace(/^(storage|attachments):/, "").split(/[\\/]/).pop(), state, r.sync == null ? null : r.sync]);
    }
    for (const r of noteRows) {
      const it = byID.get(r.id);
      if (!it || !alive(r.id)) continue;
      if (r.parent) {
        isChild.add(r.id);
        nNotes.set(r.parent, (nNotes.get(r.parent) || 0) + 1);
      }
      it.f.title = it.f.title || r.title || "";
      out.notes.push([it.key, topKey(r.id), r.title || "", noteText(r.note)]);
    }
    for (const r of ann) {
      const it = byID.get(r.id);
      if (!it || !alive(r.id)) continue;
      isChild.add(r.id);
      out.annotations.push([it.key, byID.get(r.parent).key, topKey(r.id), ANNOTATION_TYPES[r.type] || String(r.type),
        r.color || "", r.page || "", r.text || "", noteText(r.comment), it.added]);
    }

    for (const it of byID.values()) {
      if (isChild.has(it.id) || !alive(it.id)) continue;
      const f = it.f;
      const date = String(f.date || "");
      const year = /^\d{4}/.test(date) && date.slice(0, 4) !== "0000" ? parseInt(date.slice(0, 4)) : null;
      out.items.push([
        it.key, it.type, f.title || "", (creators.get(it.id) || []).join("; "), year,
        date.replace(/^(\d{4}-\d{2}-\d{2}) .*$/, "$1").replace(/-00/g, ""),
        PUBLICATION_FIELDS.map((n) => f[n]).find(Boolean) || "", f.DOI || "", f.url || "", f.abstractNote || "",
        f.citationKey || "", it.added, it.modified,
        (nPDF.get(it.id) || 0) + (it.type === "attachment" ? 1 : 0), nNotes.get(it.id) || 0, nCols.get(it.id) || 0,
        nPDFLocal.get(it.id) || 0, pdfState.get(it.id) || "",
      ]);
      for (const [name, value] of Object.entries(f)) out.fields.push([it.key, name, value]);
    }
    return out;
  }

  // Tab-separated text with a header line: far shorter than JSON for many rows
  function format(columns, rows, { maxCell = 300, more = false } = {}) {
    const cell = (v) => {
      if (v === null || v === undefined) return "";
      let s = String(v).replace(/[\t\r\n]+/g, " ");
      if (s.length > maxCell) s = s.slice(0, maxCell) + "…";
      return s;
    };
    const lines = [columns.join("\t")];
    for (const r of rows) lines.push(r.map(cell).join("\t"));
    lines.push(`(${rows.length} row${rows.length === 1 ? "" : "s"}${more ? "; more exist: raise limit or narrow the query" : ""})`);
    return lines.join("\n");
  }

  // One statement only. The snapshot connection is read-only anyway; this gives a clear message.
  function checkSQL(sql) {
    const s = String(sql || "").trim().replace(/;\s*$/, "");
    if (!s) throw new Error("sql is empty");
    if (!/^(select|with|values)\b/i.test(s)) throw new Error("Only SELECT statements (or WITH … SELECT) are allowed");
    // a semicolon outside quotes means a second statement
    if (/;/.test(s.replace(/'(?:[^']|'')*'/g, "").replace(/"(?:[^"]|"")*"/g, ""))) {
      throw new Error("One statement at a time");
    }
    return s;
  }

  return { SCHEMA, INDEXES, HELP, build, format, checkSQL, stripHTML, fileState };
})();

if (typeof Zotero !== "undefined") Zotero.ClaudeBridgeSnapshot = ClaudeBridgeSnapshot;
if (typeof module !== "undefined") module.exports = ClaudeBridgeSnapshot;
