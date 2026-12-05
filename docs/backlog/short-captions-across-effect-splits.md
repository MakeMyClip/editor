# Carry a short's captions across pieces with different effects

`planShort` captions each placed piece with `clipWords`, which lists a word that starts before a clip only when most of it is inside. Two pieces that play the source without a break but stay apart (their effects differ, so `joinContinuous` keeps them) end the caption of a word said across them where the first piece ends, though its audio runs on. Caption that word on both pieces, as `planCaptions` does across a plain split.
