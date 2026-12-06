# Fitted picture under two pixels

When a clip's fitted picture comes out under 2 px on a side, `scale`'s `force_divisible_by=2` rounds that side to 0 and the export fails in swscale ("Slice parameters … are invalid"). It takes a tiny canvas or an extreme shape: a 256x108 clip on a 2x2 canvas with blurred fill, or with contain once the clip is zoomed or moved off center (`--x 0.2`). Default contain avoids it because it pads without `force_divisible_by`. Clamp the fitted size to at least 2 px, or refuse canvases too small to show the clip.
