# Document text colors

The stored document keeps a text clip's `color`, `background` and outline and shadow colors as plain strings; the CLI and MCP check them as colors, but a hand-edited `composition.json` or a direct op with a bad color passes until FFmpeg refuses it at export. Check them with `ColorSchema` in the document schema, all at once.
