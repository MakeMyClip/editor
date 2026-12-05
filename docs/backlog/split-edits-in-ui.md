# Split edits in the browser timeline

`clip ui` draws a J- or L-cut as a straight cut: the timeline blocks follow each clip's sound window, and nothing marks where the picture cuts. The monitor already shows the right frame, since it renders through `buildFrameAtPlan`. Draw the picture cut where it falls (a notch or offset edge on the clip), and let the clip panel set and clear a split edit.
