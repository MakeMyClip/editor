# Shadows and outlines under every word's letters

A caption drawn a word at a time draws each word with its own drawtext filter, which paints the word's shadow, outline and letters together. The spoken word is drawn first, so its highlight box can't cover the other words' letters, and each word after it paints its shadow over what came before. A shadow cast sideways further than the gap between two words (`GO GO` with a large rightward shadow) then darkens the spoken word's letters. A whole line doesn't have this: drawtext paints all of its shadow, then all of its outline, then its letters.

No caption style casts a shadow sideways with a highlight (`word-highlight`'s falls straight down; `word-box` has none). Drawing every word's shadow and outline in a pass of their own, then the letters, would fix it for any style, at a third drawtext filter per word, which counts against the highlighted-word cap.
