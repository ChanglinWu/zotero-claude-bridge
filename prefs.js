// Set to true to disable every tool that writes to your library.
pref("extensions.zotero-claude-bridge.readOnly", false);
// Folder mailbox (<Zotero data dir>/claude-bridge/) for use without MCP, e.g. from Claude Desktop chat.
// Off by default: while it is off, the plugin does not touch that folder at all.
pref("extensions.zotero-claude-bridge.mailbox", false);
// Batch changes (batch_apply_additions, batch_apply_changes, batch_undo). Set to false to turn them off.
pref("extensions.zotero-claude-bridge.batch", true);
// Plugins whose tools are offered next to the bridge's own (plugin IDs, separated by commas). Empty: none.
pref("extensions.zotero-claude-bridge.extensions", "endnote-link@changlinwu.zotero,file-transfer@changlinwu.zotero");
