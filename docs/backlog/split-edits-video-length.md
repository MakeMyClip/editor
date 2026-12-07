# Plan J-cuts against the picture's own length

Ingest records one length per source, the container's. When a file's picture ends before its sound, a J-cut that holds the picture past the end is planned as a roll, and export holds the last frame for the rest. Record the video stream's length at ingest and let `planSplitEdit` take the missing picture from the clip's sound instead (the ripple, with its word check).
