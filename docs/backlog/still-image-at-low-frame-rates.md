# Export drops a still image under 12.5 fps

FFmpeg reads a PNG or JPEG as one frame lasting 1/25 s, and the export's `fps` filter keeps it only when it covers at least half a canvas frame. On a timeline made with `clip timeline new --fps 10` (or 12), a 1 s PNG intro before footage makes `clip timeline export` fail with "matches no streams"; at 12.5 fps and up it exports, the frame held for the clip's length. Loop the image (`-loop 1`) or hold the frame before the rate change. Platform targets keep the canvas rate rather than lower it into this.
