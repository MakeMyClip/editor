# Refit a caption's line when its style changes

Captions fit each line to the canvas for the style they're made with. `edit_text` changes a caption's style in place and doesn't refit its line, so a larger font size, a thicker outline or a wider shadow can push it past the safe area. Clearing the background of a `word-box` caption does the same: with a box of its own the line is drawn whole and fitted without the gaps between words, and without the box it's drawn a word at a time with them.

Making captions again with the new style refits every line. Refitting in `edit_text` would mean regrouping the caption's words, which can split it into two captions, so it's a change to what `edit_text` does; a warning when the edited line no longer fits would be the smaller step.
