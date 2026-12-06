# Exact times in the sentence outline

`clip timeline transcribe --sentences` prints each sentence's start as m:ss and leaves out its end, so a preset or recipe range taken from it is off by up to a second. The exact times are in `clip timeline transcribe <clipId>` (each word's `startSec` and `endSec`), which SKILL.md now points to. Print the start and end to the hundredth of a second in the outline.
