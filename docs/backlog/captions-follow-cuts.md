# Captions follow cuts

Captions don't move when `remove_silence`, `cut_words` or a trim changes the clip under them; the user runs `caption_speech` again. Make those edits ripple or drop the captions over the cut, or remake the affected captions in the same edit.

Author cards have the same gap. A cut before an end card moves its background (on the picture track) but not its lines (on `cards`), so the lines outlast the picture and export refuses; the user removes the card and adds it again at the new end. Ripple text tracks with the picture, or move a card's lines with its background.
