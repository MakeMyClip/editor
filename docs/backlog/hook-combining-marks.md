# Hook rows with combining marks

A hook's rows are spaced by its glyphs' bounds, and a combining mark counts as extra height both above and below its letter, since its bounds don't say where shaping puts it. So text typed in decomposed form (NFD), such as Vietnamese, can space its rows wider than the same text in composed form (NFC). On a short frame, such as a 3-line `hook-card` on 1080×1350, that can mean a refusal for NFD text that fits in NFC. Normalize the hook text to NFC before fitting it, and count each remaining mark on the side it attaches to.
