---
name: zotero
description: Work with the user's Zotero library through the Claude Bridge for Zotero tools. Subcommands - push (save papers found in this conversation, by title, short name, DOI or arXiv ID), save (web page with a full snapshot), ask (answer from the library with citations), read (export items to a local Markdown knowledge base), review (literature review from the library), sort (organise collections, also for a goal such as a review), explain (answer the user's highlights and save the answers as notes), folders (short notes on what each collection holds), cite (BibTeX or bibliography for a manuscript), marks (the user's highlights and comments), map (library guide and collection tree), check (library health, duplicates). Use whenever the user types /zotero or @zotero, or says things like "push this paper to Zotero", "add these to Zotero", "save this page to Zotero", "organise my Zotero", "what does my library say about", "what did I highlight about", "merge the duplicates", "推送到 Zotero", "存到文献库", "把这个网页存到 Zotero", "整理我的 Zotero", "从 Zotero 里找", "写文献综述", "我标红的内容", "解释我的高亮", "文件夹说明", "合并重复".
argument-hint: "push|save|ask|read|review|sort|explain|folders|cite|marks|map|check [what]"
---

# Zotero

The library is reached through the tools of the **Claude Bridge for Zotero** plugin, which runs inside the
user's own Zotero (no API key). Request, if one came with the command: `$ARGUMENTS`

Take the first word as the subcommand. Without one, infer it: a paper title or identifier → push; a web page
→ save; a question → ask. With no request, list the subcommands in a few lines.

## Always

1. **Call `library_map` first, once.** It returns the user's own guide and a compact collection tree with keys.
   The guide overrides the defaults in this skill (where new items go, what to ignore, how to file).
   Do not call `list_collections` to explore.
2. **Never** operate Zotero by screen control or by clicking its UI, never touch `zotero.sqlite`, and never
   call the plugin's HTTP address yourself. If the tools are missing, see "If the tools are missing".
3. **Never save a paper twice.** Search first; an existing item is added to another collection.
4. **Ask before changing what exists**: moving items, removing them from collections, bulk tagging, editing
   fields, merging. Show the plan and wait. Adding papers the user asked for needs no question.
5. Nothing is deleted for good, and the trash is never emptied. Items tagged `no-agent` are not returned by
   any tool: do not try to reach them another way.
6. Report compactly (a table, not JSON), always with item keys (8 characters, e.g. `ABCD2345`), and end
   with what changed in Zotero.

## Reading cheaply

Go down this list only as far as the task needs. Each step costs more than the one before.

| Need | Tool |
|---|---|
| Counts, "in A but not in B", missing PDFs, anything over the whole library | `query`: one SQL SELECT on a read-only copy, answered as a table |
| Whether a paper really has its PDF | `pdf_state` in `query` (`items`) or `fileState` in `get_item`: `local` means the file is on this computer. `pdfs` only counts attachment records. `to_download` and `no_remote_metadata` mean the file is not here, though it may be on the user's other computer: say "not on this computer", not "no PDF" |
| Candidate papers on a topic | `search_items` inside a collection key; `mode: "everything"` if titles are not enough |
| What the user found important | `search_annotations`: their own highlights and comments |
| Where many papers speak about something | `read_items` with `queries`: the sentences that hold the words, each with a passage number (`P12`) and page; one call for all papers, also for a whole collection |
| The surroundings of a sentence | `read_items` with `passages: ["KEY:P11-P13"]`: those passages in full |
| The full text of a few papers | `read_items` without `query` (one call, shared size limit); `get_fulltext` to page through one |
| Text that should stay on disk | `export_markdown` |

- One `read_items` call for several papers, never `get_fulltext` paper by paper.
- A query is 2–4 words that occur together in the text. Give the synonyms, the abbreviation and the other
  language as further `queries` in the same call (`["boundary conductance MW", "TBC MW", "界面热导"]`): a paper
  often defines a term once and uses the abbreviation afterwards. When it misses, ask again with other words;
  read full texts only for the one or two papers that still need it.
- A sentence is not its context. Before a number, a condition or a "not" goes into the answer, read the
  passages around it (`passages`) and check what it refers to: sample, temperature, unit, with or without.
- **Screen by content, not by tags.** Use collections, title and full-text search, passages and the user's
  highlights. Tags are hints at best: many come from publishers' websites or from keyword rules, so they
  miss papers and mislabel others. Never drop a paper because a tag is missing.
- A call that runs longer than about 45 s returns `{"status": "running", "job_id": …}`: collect the result
  with `get_job`; do not call the tool again.

## Changing many items

1. `batch_plan` with all operations (add or remove tags, add to or remove from collections, set fields,
   move attachments and notes to another item, merge). It changes nothing and returns a summary and a `plan_id`. `select` takes a `query` SELECT, so
   "everything in collection X without tag Y" needs no list of keys.
2. Show the summary. Plans that only add tags or collection memberships: `batch_apply_additions`.
   Anything else: `batch_apply_changes`, only after the user agreed.
3. Report the `plan_id`. `batch_undo` reverts a run, except merges.

**Duplicates:** `find_duplicates` with `mergeable: true` returns sets that are safe to merge, each as
`[keep, other, …]`. Before merging, find out which keys the user's own files cite (a merged copy's key stops
working) and put that key first. Merge through a batch after the user agreed; the copies go to Zotero's
trash. Sets listed as `held` are left to the user.

Duplicates, in two calls: `find_duplicates` with `advise: true` says for each set whether it is one paper saved
twice (`relation: same`) or something else (two versions, a title written differently: ask first), which item
to keep and why, and what each copy still holds. Show the user the sets, then one `batch_plan` operation does
the rest: `{"op":"set_aside","pairs":<pairs from the answer>,"to":"<the user's to-delete collection>"}`. The kept
item joins the copy's collections and takes over its attachments (with highlights) and notes; a file it already
has stays on the copy; the copy is left in that one collection. Copies marked `parked` are the user's to handle.
Deleting stays with the user. To move children only: `{"op":"move_children","from":"COPY","to":"KEEP"}`.
A `query` answer that begins with `(CUT:` is incomplete: fetch the rest with the LIMIT and OFFSET it names
before counting or comparing.

## push: save papers

`/zotero push <title | short name | DOI | arXiv | URL | "all" | "#3"> [to <collection>] [#tag …]`

1. **Which papers.** Short names ("the AlphaFold paper", "#3", "all") refer to papers already in the
   conversation. Collect title, authors, year and any identifier shown.
2. **Identifier for each.** From a doi.org or arxiv.org URL directly. Otherwise look it up:
   - with a shell: `curl -s "https://api.crossref.org/works?rows=3&select=DOI,title,author,issued,container-title&query.bibliographic=<url-encoded title, first author, year>"`,
     or for preprints `curl -s "http://export.arxiv.org/api/query?max_results=3&search_query=ti:%22<title>%22"`;
   - without a shell: web search.
   Accept a match only if title, year and first author agree; ask when two candidates are plausible.
   Never invent an identifier or metadata.
3. **Add** all identifiers with one `add_by_identifier` call. Collection: the one the user named, else the
   guide's default, else `Claude Inbox`. No identifier: `save_webpage` on the paper's landing page, and
   only as a last resort `add_item` with the metadata you actually have.
4. **Report** per paper: title · added / already in library / failed · key · PDF found · collection.
   Mention `possibleDuplicates` when a result lists them.

## save: web pages

`/zotero save <URL | page found in this conversation> [to <collection>]`

For pages that are not papers: conference sites, calls for papers, news, documentation, datasheets.
`save_webpage` stores a full snapshot that is indexed for search; journal and news pages get proper metadata
from Zotero's site translators. Saving the same URL again adds a dated snapshot to the existing item.
Report title, type, key and how much text the snapshot holds; say so when it holds very little (login wall,
cookie banner). Offer a short `add_note` with the key facts (dates, fees, deadlines) when they matter.

## ask: answer from the library

`/zotero ask <question>`: find candidates (`search_items` in the fitting collections, `search_annotations`),
then one `read_items` call with the question's key words and their synonyms as `queries`, then the
passages around the sentences the answer rests on. Answer with item keys and pages, keep
the user's own comments apart from the papers' words, and say plainly what the library does not cover.

## read: local knowledge base

`/zotero read <keys | "selected" | collection | search> [into <folder>]`

Resolve the items ("selected" → `get_selected_items`; confirm when a search gives more than about 20), then
`export_markdown` into the folder given, else `<project>/zotero-kb/` (absolute path). Each item becomes one
Markdown file with metadata, abstract, notes, annotations and full text, plus `index.md`. Existing files are
kept; `overwrite: true` refreshes them and keeps the old versions in `.previous/`. Read `index.md`, then
search the files as needed.

## review: literature review

`/zotero review <topic> [length, format, focus]`

1. Find the papers: several searches (synonyms, abbreviations, `mode: "everything"`) and a `read_items`
   passage screen over the fitting collections. Show the shortlist (key, year, title).
2. `export_markdown` the shortlist into `<project>/zotero-kb/<topic>/` and read from there.
3. Build an evidence table (paper · problem · method · setup · key result · limitation): `review-matrix.md`.
4. Write `review-<topic>.md`: themes, comparison, open problems. Cite only items from the library and mark
   claims that would need other sources.
5. `export_citations` with `format: "bibtex"` → `references.bib` next to the draft.
6. List the gaps: subtopics with few or no papers, and offer to find and push papers for them.

## sort: organise

`/zotero sort [goal]`, e.g. `sort unfiled`, `sort for a review on chiplet thermal management`.

1. **Survey** with `query` (what sits where, what has no collection, what lacks a PDF) and read titles and
   abstracts where a title is not enough.
2. **Design.** Keep the user's structure and the guide's rules. For a goal such as a review, search the whole
   library and build one collection for it with a few subcollections; items are added there, not moved.
3. **Show the plan**: the tree with counts, sample titles per node, what would leave a collection, and what
   you could not place. Wait for the user.
4. **Apply** as one batch (see "Changing many items") and report the `plan_id`.

## explain: answer the user's highlights

`/zotero explain [paper | recent | colour | words]`

A highlight often marks a passage that is dense or was not understood, and so asks for an
explanation. Start with highlights that carry a question (a comment, or the tag `question`), newest first
(`search_annotations`, or `query` on the `annotations` table). Check the item's notes first: do not answer
twice. Read around each highlight with `read_items` (`queries` from its words, then `passages`), not the
whole paper unless it is short.

For each highlight write what the paper says, then the explanation, and keep the two apart. Say what was
not read (figures, supplement, cited papers). Where the user doubts a paper, say what can be checked and how;
give no verdict. Save one note per paper under the item: `add_note` with `parent_key` and the tag
`agent-explain`.

## folders: say what each collection holds

A folder note is a few sentences kept in a collection: its subject, materials, methods, the kinds of items,
and where neighbouring things are kept instead. `library_map` shows the start of each note on the
collection's line; `describe: [keys]` returns notes in full.

- Use them to decide where to look, never as a source: what papers say is read from abstracts and full text.
  A missing or outdated note is no obstacle, search anyway.
- Write with `set_collection_summary`, at most 800 characters, the first sentence carrying the gist. Write in
  English by default: most of the literature is, and the notes then carry the field's terms. When the user also
  wants their own language, add it as a second paragraph under the English, never instead of it; when adding a
  language to an existing note, keep the text that is there. Name no
  papers and no findings: papers are added, merged and removed. Draft from the titles (`query`); read a few
  abstracts where the name is vague or two neighbouring collections share a material but differ in purpose.
  Write "not here" only about collections that were looked at.
- `library_map` marks a note "may be outdated" when the collection changed much. After filing papers, or on
  that mark, offer to refresh the notes concerned. A note the user edited is replaced only when they agree.

## cite · marks · map · check

- `cite <file.tex | file.md | keys | collection> [bibtex | biblatex | ris | CSL style]`: for a manuscript,
  match its citation keys or reference titles to library items and list citations that are not in the
  library. For LaTeX, `export_bib_file` writes the `.bib` next to the manuscript (by keys or a whole
  collection) and returns only the entry keys; `export_citations` returns the text instead, 60,000
  characters at a time. The entry key is the item's citation key in Zotero: cite with it, never invent one.
- `citation_counts <keys>` goes online (Crossref or OpenAlex) and sends only each DOI, or the title when
  there is none: use it when the user asks how often something is cited, and check a title match. Google
  Scholar has no interface for programs: give the user the `scholarLink` from `get_item` to open.
- `marks <words | colour | collection>`: `search_annotations`. Quote the marked text with paper, page and key.
- `map`: show `library_map`. To create or change the guide, draft about one page of rules (structure, filing,
  what to ignore with `hide: A; B`), show it, and save with `set_library_guide` after the user agreed.
- `check`: `library_overview` and `find_duplicates` with `mergeable: true`; offer `find_pdf` for items
  without a PDF.
- Also: `add_note` (Markdown) on an item, `attach_file` for local files (absolute paths in the home folder;
  `mode: "link"` leaves the file where it is), `select_in_zotero` to show an item to the user.

## If the tools are missing

- **Claude Code, Codex or another MCP client**: Zotero must be running with the plugin installed (Zotero →
  Tools → Plugins → drag in the `.xpi` from https://github.com/ChanglinWu/zotero-claude-bridge/releases),
  then start a new session. With a shell, `curl -s http://127.0.0.1:23119/claude-bridge/info` tells which:
  connection refused → Zotero is not running; `No endpoint found` → the plugin is not installed.
- **Chat without the tools (Claude Desktop chat, claude.ai)**: say once that here you can search the
  literature but cannot save to Zotero or work with the library. Search the web, list the papers with DOI or
  arXiv links, and give the user the `/zotero push …` command to run in Claude Code. Do not ask for folder
  access and do not use screen control.
- **Folder mailbox** (only when the user says they turned it on): write a request to
  `~/Zotero/claude-bridge/inbox/<id>.json` as `{"id": "<id>", "tool": "<name>", "arguments": {…}}` and read
  the answer from `~/Zotero/claude-bridge/outbox/<id>.json`. `status.json` there is refreshed every 30 s
  while it is on.
