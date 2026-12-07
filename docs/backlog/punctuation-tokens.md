# Punctuation given as a token of its own

whisper.cpp with `-sow` starts a word at each token that begins with a space, so most punctuation stays on its word, but a mark set off by spaces comes out as a word of its own: a dash (`—`, `-`), sometimes an ellipsis or a quote. Captions then treat it as speech. Plain styles glue only the closing marks `joinWords` knows (`,.!?;:%)]}` and their CJK forms) and leave the rest spaced off (`Hello …`). The word-timed looks (`word-highlight`, `sentence-highlight`, `word-box`, `one-word`) also attach `…`, `”`, `’` and closing brackets to the word before, so the highlight never lands on them. Any other mark still takes a highlight of its own, or shows alone in `one-word`.

Fixing it for every style is one change: decide per mark whether it closes (joins the word before), opens (joins the word after) or stands alone (dashes), and use that both for joining the line and for word timings. Straight quotes and guillemets can open or close, so they need pairing across the transcript, which a stray apostrophe token can throw off.

Sentence ends have the same gap: `endsSentence` takes a straight closing quote or bracket after `.`, `!` or `?`, but not a curly one, so `said.”` doesn't end a caption in any style, and a `.` and `”` given apart (attached to the word in the word-timed looks) don't either. The same per-mark table would let it.
