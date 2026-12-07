# Show a lone caption in the last frame

With `--words 1` or the `one-word` caption style, a word that starts in a clip's last frame can get a cue shorter than a frame, so no frame shows it. Adjusting the first cue's start broke fractional clip boundaries in captions and shorts, so this case remains open. A fix must never start a cue later, must draw a cue that begins at a fractional clip start at segment time zero, and must keep a short's cue inside its picture.
