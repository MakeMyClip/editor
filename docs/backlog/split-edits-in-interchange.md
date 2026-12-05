# Split edits in Final Cut, Resolve and Premiere export

Interchange export refuses a timeline with a J- or L-cut. Premiere's xmeml can carry one as audio clipitems whose start and end differ from their linked video clipitems; FCPXML has `audioStart`/`audioDuration` on a clip. Carry them through `interchange-layout.ts` (a per-item picture window beside the sound window), and check the import in each editor before dropping the refusal.
