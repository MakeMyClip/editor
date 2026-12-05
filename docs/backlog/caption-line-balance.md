# Caption line balance

`groupCaptions` fills each line greedily, so a short style such as `bold-yellow` (3 words) can leave a lone word when the next pair is too wide: "This is the / one trick that / changed / everything". Break where the speech pauses or a phrase ends, and even out line lengths, so the last line isn't a single short word.
