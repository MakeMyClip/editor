# Fitted picture under two pixels

Contain with a zoomed or off-center clip sizes the picture with `scale`'s `force_divisible_by=2`, so a side fitted under 2 px rounds to 0 and the export fails in swscale. It takes a tiny canvas or an extreme shape: a 256x108 clip on a 2x2 canvas with `--x 0.2`. Default contain keeps odd sides and fails only below half a pixel. Fit to even sides of at least 2 px, as blurred fill does, or refuse canvases too small to show the clip.
