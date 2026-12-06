# Exact times in the sentence outline

`clip timeline transcribe --sentences` prints each sentence's start as m:ss and leaves out its end, so a preset or recipe range taken from it is off by up to a second. The exact times are in `clip timeline transcribe <clipId>` (each word's `startSec` and `endSec`), which SKILL.md now points to. Print the start and end to the hundredth of a second in the outline.

A word that straddles a cut is also cut short in `clip timeline transcribe <clipId>` and missing from the next clip, so the end of a line whose last word straddles a cut can't be read from the CLI at all. MCP `timeline_transcript` gives each sentence's exact `startSec` and `endSec`; the outline should too.
