# Where an end card starts

SKILL.md and the gallery say an end card's `fromSec` is `durationSec` from `timeline show`. That is the end of the longest track, so when an overlay or audio track runs past the picture, the card preset refuses it: the card must start where the picture track ends. Report the picture's end in `timeline show` (or have `end-card` take only a length) and point the docs at it.
