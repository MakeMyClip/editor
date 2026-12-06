# Text windows on the frame grid at a speed change

Export times each text clip's window, and each highlighted word's, in segment seconds rounded to the millisecond. Over a clip with a speed change those times fall between frames, and the rounding can move an edge by a frame: at 30 fps and 1.5×, a word said 0.1 source seconds in lights on frame 3 (`gte(t,0.067)`), not frame 2 (2/30 s). Put each edge halfway between the two frames it falls between, so the comparison picks the right frame however it rounds.
