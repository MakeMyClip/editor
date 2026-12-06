# Captions that make no cues

`planCaptions` replaces the caption track even when the stored transcripts give no words inside the clips (for example, after a cut removed all the speech), so `timeline captions` empties the track and reports 0 captions. `clip timeline recipe` refuses that case. Refuse it in `planCaptions`, or keep the old captions.
