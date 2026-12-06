# Fitted picture under two pixels

Contain with a zoomed or off-center clip sizes the picture with `scale`'s `force_divisible_by=2`, so a side fitted under 2 px rounds to 0 and the export fails in swscale. It takes a tiny canvas or an extreme shape: a 256x108 clip on a 2x2 canvas with `--x 0.2`. Default contain and blurred fill keep odd sides and fail only below half a pixel. Keep odd sides there too (with `crop`'s `exact`), or refuse canvases too small to show the clip.
