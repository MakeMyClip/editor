# Timeline editing

## Assemble clips

The single-file tools each produce a new output file. To assemble several clips into one edit — with non-destructive trims, transitions, and **undo/redo** — drive the **timeline**: a composition document that is the source of truth for the assembled edit. The CLI, the browser UI, and this skill all mutate the same document.

```bash
npx -y @makemyclip/editor timeline new                       # start an empty composition
npx -y @makemyclip/editor timeline add-media intro.mp4       # ingest + append a clip
npx -y @makemyclip/editor timeline add-media demo.mp4
npx -y @makemyclip/editor timeline transition <afterClipId> fade 0.5
npx -y @makemyclip/editor timeline show                      # read tracks, clips, timings
npx -y @makemyclip/editor timeline export final.mp4          # compile the document to a render
npx -y @makemyclip/editor timeline export cut.fcpxml         # or hand it to Final Cut (cut.xml: Premiere, Resolve)
```

Prefer the timeline over chaining single-file tools whenever the user is *assembling* a video (multiple clips, transitions, a final render): edits are non-destructive and reversible (`timeline undo` / `redo`, `timeline log`), and `timeline at <sec>` / `timeline frame <sec>` give you read-only eyes on the current document before you change it. Run `npx -y @makemyclip/editor timeline --help` for the full subcommand list.

## Cut pauses

To cut the pauses out of a talking clip already on the timeline, use `timeline silence <clipId>` instead of the single-file `silence_remove`: it splits the clip into back-to-back sub-clips that keep the speech, moves later clips on the track up, and lands as one edit that `timeline undo` reverses. `--sensitivity` (0–1, default 0.5) cuts more as it rises; `--dry-run` prints the kept source windows and the seconds removed without changing the document. Captions, cards, hooks and other text over the picture follow it, here and after any other cut, trim, move or removal, as long as every clip is on one video track. Later clips on audio tracks don't move.

## Check hard cuts

After cutting, run `timeline check` before exporting: it lists every hard cut whose audio is loud right at the join (usually a clipped word or a click) and writes a contact sheet (`--sheet out.jpg`) with the outgoing clip's last frame and the incoming clip's first for each cut. Open the sheet to see the jumps. A flagged cut is a reason to trim or move that boundary, not a verdict. Export fades the audio over 8 ms on each side of every hard cut, so a cut through steady sound doesn't click; the check still flags cuts in sound, since those can clip a word.

## Find words and sentences

To read what's said in a clip, run `timeline transcribe <clipId>`: it returns the clip's words with their timeline times, so you can find a sentence before cutting around it. For a long recording, read `timeline transcribe --sentences` instead: one line per sentence of the whole timeline (`12:34  #1400–1413  clip_ab12  text`, the time, the word indices, the clip it starts in), and `--from S --to S` for a stretch; pipe it through `head` to read a page at a time.

Transcription is optional and runs a local whisper.cpp; if it isn't set up, the command says how (install whisper.cpp, download a model, set `MAKEMYCLIP_WHISPER_MODEL`). The first run per source file takes a while; later runs reuse the stored transcript. Whisper tends to leave out filler words like "um", so don't rely on the transcript to find them.

## Remove words and retakes

To cut by words, use the `index` values from `timeline transcribe`: `timeline cut-words <clipId> <fromIndex> <toIndex>` removes those words (inclusive) and moves later clips on the track up. Add `--transcript <transcriptId>` from the same `timeline transcribe` output so the cut is refused, not misplaced, if the clip was transcribed again since. The transcript also lists `retakes`, phrases said twice in a row; `timeline remove-retakes <clipId>` cuts the earlier take of each (`--dry-run` lists them first).

At a sentence break or a restart, each cut edge lands in the pause the audio shows there: the speaker's pause before the cut words stays, and 0.1 s of room tone before the next ones, so the next sentence keeps its first syllable. Inside a sentence the edge follows the transcript.

The result's `warnings` name an edge with no clear pause in the audio, which follows the transcript too: listen to it or check it. They also name a word whisper timed into the pause, which the transcript and captions next to the cut may still show or leave out.

Each is one edit that `timeline undo` reverses. A cut splits the clip, so transcribe the resulting clips again before the next cut, and run `timeline check` afterwards.

## Make J-cuts and L-cuts

To let the sound run across a cut, make it a split edit with `timeline split-edit <clipId> L|J` on the clip after the cut. An L-cut brings that clip's picture in early while the outgoing clip is still talking; a J-cut starts its sound under the outgoing picture. The sound cut stays where it was and only the picture cut moves.

With transcripts, an L-cut's picture comes in just before the outgoing clip's last phrase, and a J-cut's picture cuts at the first pause in the incoming speech; `--word <index>` names the word to cut before instead (a word of the outgoing clip for L, of the incoming clip for J), and `--offset <sec>` sets the distance yourself. Without a transcript, or when the outgoing clip of an L-cut is one phrase, it uses 0.5 s and its `notes` say so; timed from the speech, it leaves each clip at least 1 s of its own picture. If the source has no picture to spare at that edge, it trims the sound to make room and moves later clips on the track up, and refuses if that would cut a word. The `notes` say where both cuts landed; `--dry-run` prints them without changing the document.

`timeline split-edit <clipId> none` makes the cut straight again, and `timeline undo` reverses any of them. `timeline check` measures the audio at the sound cut and shows the frames at the picture cut.

Make split edits after the cuts: a later cut or trim through one can leave a clip without picture, which export refuses with the fix. A split edit can't share a cut with a transition or sit next to a speed change, and it renders in the mp4 only. Over MCP it's the `split_edit` verb in `timeline_edit`.

## Open the local UI

```bash
npx -y @makemyclip/editor ui
```

Starts a tiny local server on `http://127.0.0.1:5573` and opens your browser. The UI renders the session log (every op the agent has run), shows result paths and timestamps, and lets the user click an op to play its output. Useful as a companion to the chat-driven workflow — the user can watch the session evolve in real time and check outputs without touching the terminal.

Local-only. The UI is a dark timeline editor: drag-drop import, a monitor (the composited frame at the playhead), an editable timeline (select a clip to trim / split / move / transition / remove, or frame it: fill, zoom, position), the output shape and loudness (the timeline's Output button: 16:9, 9:16, 1:1, 4:5; off, -14 or -16 LUFS), captions from transcripts (the timeline's Captions button), one-click export (the Export caret also writes a project for Final Cut Pro, Resolve or Premiere), timeline undo/redo, and snapshot — so the user can take over visually whenever the agent goes off-script.
