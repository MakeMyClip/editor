# Overlapping text in Premiere XML

`writeXmeml` writes each text track as one SRT with a cue per clip, so clips that show at the same time (an author card's name and role, or handle and call to action) become overlapping cues on one caption track. Merge clips that share a time range into one multiline cue, ordered top to bottom by `baselineY` or anchor.
