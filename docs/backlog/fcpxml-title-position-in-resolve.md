# FCPXML caption position in Resolve

In DaVinci Resolve 21.2.1, captions exported to FCPXML arrive as titles in the middle of the frame, though the mp4 places them near the bottom. Their text, timing, font and color arrive. Resolve seems to ignore the Basic Title `Position` param in `src/timeline/interchange-fcpxml.ts`; try `adjust-transform` on the title, and check it in Resolve and Final Cut. When fixed, update `docs/integrations/davinci-resolve.md`.
