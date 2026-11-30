# Say why undo is unavailable in clip ui

When the next undo or redo step is an op-log entry this version can't read (one a newer clip recorded), `/api/timeline/history` reports `canUndo: false` and the browser just disables the button. The CLI and MCP say why (`historyBlockedMessage`). Return the blocked state from the history endpoint and show that message beside the disabled control.
