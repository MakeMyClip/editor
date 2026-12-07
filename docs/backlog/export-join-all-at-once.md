# Join export segments in one step

Export joins the segments one at a time, and every join re-encodes everything joined so far, so export time grows with the square of the cut count and the first clip's sound goes through one AAC encode per cut. A 60-minute recording cut at 514 pauses took hours to export even at 160x90. Join all segments in one step instead (one concat over every segment, or the concat demuxer over segments cut to their exact length), keeping each segment cut to where it ends on the timeline so the round-ups still can't add up.
