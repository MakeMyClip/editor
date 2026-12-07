# Word highlight on a line with its own box

A caption with a word highlight and a box of its own is drawn whole, without the highlight: FFmpeg sizes the box to the line as it shapes it (kerned, on 7.x), while the words are placed one by one by their advances, so a word could fall outside it. `drawbox` sized from the words fits, but on yuv420p it blends each chroma sample four times, so a see-through box such as `black@0.6` comes out gray. Draw the box with drawtext's `boxw` where FFmpeg has it (6.1 and later), or measure the kerned line.
