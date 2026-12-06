# Captions over clips with no transcript

`planCaptions` without a `clipId` replaces the whole caption track but makes cues only for clips whose source has a stored transcript. When one source is transcribed and another isn't, `timeline captions` and `clip timeline recipe` remove the captions over the untranscribed clips and add none there. Keep the captions over clips it can't caption, or refuse and name the sources that need `timeline transcribe`.
