# Replay cost of big caption batches

`applyOps` applies one op at a time and copies the document for each, so a batch of thousands of caption clips (one-word captions over an hour of speech) takes seconds to plan, and MCP replays the batch again in verb lowering and at commit. `caption_speech` and `clip timeline recipe` both pay it; a recipe on a short (a few hundred cues) doesn't notice. Add a bulk op that replaces a text track's clips in one step, keeping one undo entry.
