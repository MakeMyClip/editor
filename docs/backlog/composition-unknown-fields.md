# Keep composition fields a newer clip wrote

`readStoredComposition` in `src/timeline/document-store.ts` parses `composition.json` with Zod, which drops keys it doesn't know. When a newer clip adds a field (on the document, a track or a clip) and an older clip shares the workspace, the older clip's next write (an edit, an undo or a redo) saves the document without that field, while the op log still lists the edit that set it. Keep unknown keys through a read and write, or refuse the write when parsing would drop them.
