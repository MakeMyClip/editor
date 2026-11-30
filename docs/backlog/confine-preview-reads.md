# Re-check the thumbnail and the renderability check against the workspace

The render paths re-check each registered file with `confinedMediaMap`. Three reads for `clip ui` and MCP callers still take the registry as ingested (`buildMediaMap`):

- `GET /api/media/thumb` in `src/ui/server.ts` reads the file a `mediaId` names for a filmstrip thumbnail, so a file swapped for a symlink out of the workspace, or one the CLI registered from outside it, is read. Confine that one file (`resolveInWorkspace(info.path)`, 403 on `WorkspaceBoundaryError`).
- `GET /api/timeline/exportable` in `src/ui/server.ts` and `timeline_show` in `src/mcp/server.ts` (`describeComposition`) report such a timeline as exportable, then the export refuses it. Run the check on `confinedMediaMap(comp)` and turn a `WorkspaceBoundaryError` into a blocker. Found by the Codex review of the render-path fix (2026-11-30).
