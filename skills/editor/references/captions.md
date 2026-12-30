# Speech captions and fonts

Run each `timeline` command with `npx -y @makemyclip/editor` in front of it.

To caption speech, run `timeline captions` once the cuts are done: it turns the stored transcripts into text clips on a `captions` track above the video, timed to the words, and export burns them in. With no clip id it captions every transcribed clip and replaces the whole caption track; `timeline captions <clipId>` replaces only the captions over that clip. It stops, changing nothing, when it would remove captions it can't make again: those over a clip whose source has no transcript (the error lists them), or all of them when the cut has no transcribed speech left. It can't tell when such a caption says the same words as a transcript of another clip, so it replaces that one.

## Phrase length

Captions are short phrases (up to 7 words, with breaks at pauses and sentence ends). When a phrase needs more than one caption, the editor favors breaks at pauses within the phrase, at clause endings, and before words such as "the" or "of". It also favors lines of similar width and avoids leaving a word on its own when it can. `--words 1` shows one word at a time.

## Caption styles

Style with `--font <size> --color <color> --anchor <position> --background <color|none>` (default white on a dark box, bottom center). `--style bold-yellow` (heavy yellow letters with a black outline and shadow, up to 3 words, no box: the short-form look) or `--style clean-box` (white on a dark box, up to 5 words) starts from a ready look; `--style word-highlight` (the spoken word turns yellow), `--style sentence-highlight` (the same in sentence case, a little larger, so most captions hold 2 words), `--style word-box` (the spoken word sits on a purple box) and `--style one-word` (one big word at a time that pops in) follow the speech word by word (a new text for a caption, over MCP's `edit_text`, drops its word timings, so run `timeline captions` again instead).

Each highlighted word slows export, so the captions over one clip are highlighted for up to 300 words (about 2 minutes of speech); past that they're drawn whole and the `warnings` say so, and `timeline split` on a long clip keeps the highlight. The other flags and `--words` override a style; `clip timeline presets bold-yellow` says when each fits.

## Outlines, shadows and fonts

`--outline <width>[,<color>]`, `--shadow <x>,<y>[,<color>]` and `--uppercase` add an outline, a shadow or capitals, on captions and on `timeline add-text` (over MCP: `style`, `outline`, `shadow` and `uppercase`). `--font-family <name>` draws them in an installed font (such as Montserrat) and `--font-weight <100-900>` picks its weight (700 is bold, 900 black); `timeline add-text` takes the same flags, and over MCP they're `fontFamily` and `fontWeight`.

`clip fonts` lists the free fonts recommended for captions, whether each is installed, and where to get it. The editor never downloads a font: ask the user before downloading or installing one, and install the static file of each weight, since a variable font file draws at its default weight only. A family that isn't installed falls back to a system font (bold from weight 600 up), and the reply's `warnings` say so.

## Placement and timing

On a vertical (portrait) canvas captions sit above the bottom quarter and keep 14% in from each side, clear of the Shorts, Reels and TikTok overlays; `--margin <px>` sets the distance from the bottom (or top) edge. A line never gets wider than fits at its font size (22 characters at the default size on 1080x1920), so a bigger `--font` makes shorter lines.

Captions follow later edits: when a cut, trim, move or removal changes the clips under them, they move with the footage, lose the words that were cut, and go when all of their words do, in the same edit. The command's `text` counts them (`moved`, `shortened`, `removed`), and its `warnings` name what's left to do by hand, such as a rewritten caption over a cut (it keeps its text) or words a longer clip now plays. Run `timeline captions` again to group the lines afresh.

Captioning is one edit that `timeline undo` reverses, and `timeline frame <sec>` shows a captioned frame.

## Missing characters

Text outside Latin (Cyrillic, Chinese, Japanese, Korean) is drawn with an installed font that has its glyphs; if none does, export says which characters are missing — install a font (for CJK, Noto Sans CJK) or set `MAKEMYCLIP_FALLBACK_FONT` to a font file. Nothing is downloaded.
