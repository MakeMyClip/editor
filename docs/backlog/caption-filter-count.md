# Caption filter count on long clips

Every caption over a clip adds drawtext filters to that clip's whole segment, and FFmpeg runs each of them on every frame even while it is switched off. Word-timed styles add two filters a word. A 60 s clip with 50 word-timed captions exports as fast as plain ones (5.5 s on an M-series Mac), but one 2-minute clip with 300 three-word captions takes 142 s instead of 11 s. Draw each caption only over the frames it covers, for example by splitting a long segment at caption boundaries or retexting a fixed set of drawtext filters with `sendcmd`.
