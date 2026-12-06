# Say when the font drops a word highlight

A caption with a highlight is drawn whole, without it, when its line can't be laid out a word at a time. Captions warn when the reason is in the text: a script FFmpeg shapes or orders itself, a tab or line break, a box of the line's own, or the highlighted-word cap. They don't warn when the reason is in the font: a glyph or space it doesn't have, a soft hyphen it maps, a variation selector, or metrics it can't read. Those depend on the font file export picks, which planning knows only through `captionFonts`.

Returning the layout's reason from `wordLayout` and running it at planning time with the same font lookup would let `timeline captions` (and export) name the character and suggest a font that has it.
