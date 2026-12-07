# Preset range minimum and float rounding

`planPreset` checks the 0.5 s minimum with `toSec - fromSec >= MIN_RANGE_SEC` (and `to - from < MIN_RANGE_SEC` after the cuts move), so a range like 0.2–0.7 is refused: `0.7 - 0.2` is 0.49999999999999994. Compare with a small tolerance, as `cards.ts` does with `TIME_ROUNDOFF`.
