# Cuts through a split edit

`split` and `remove_silence` don't look at a J- or L-cut next to the cut they make, so a cut inside a split edit's overlap can leave a clip with less than a frame of its own picture, and export then refuses with "The split edits at … leave it less than a frame of picture". SKILL.md says to make split edits after cutting, and zoom presets already refuse this case. Refuse the cut with the same message, or move the picture cut with it. Found by a Claude review of `next` against `main` for v0.7.0.
