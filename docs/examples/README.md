# Example scripts

Each script runs the whole CLI path on your own recording: add it to the timeline, cut the pauses, transcribe it, lay the edit and export an mp4. Read one to see the commands in order, or run it as is. The [example gallery](../gallery.md) shows what each recipe looks like on a sample video.

| Script | What you get | What you pick |
| --- | --- | --- |
| [`talking-head.sh`](talking-head.sh) | A slow push-in on the hook, a punch-in on the key line, bold-yellow captions, a name tag and an end card | `--hook`, `--key`, `--tag`, `--end-card`, `--name` (and optionally `--role`, `--handle`, `--cta`) |
| [`explainer.sh`](explainer.sh) | A pull-back at the reveal, captions on a dark box, a name tag and an end card | `--reveal`, `--tag`, `--end-card`, `--name` (and optionally `--role`, `--handle`, `--cta`) |
| [`word-pop.sh`](word-pop.sh) | A punch-in on the hook and on the key line, one big word at a time and an end card | `--hook`, `--key`, `--end-card`, `--name` (and optionally `--handle`, `--cta`) |
| [`short.sh`](short.sh) | A 9:16 short cut from a long recording: whole sentences, captioned, at -14 LUFS | The sentences, as `<clipId> <from> <to>` word ranges |

The recipe scripts prepare and export the main timeline. By default they set it up for TikTok (1080x1920, -14 LUFS). Set `TARGET=reels`, `shorts` or `youtube` for another platform.

## Before you start

- **Node 24** and **bash**. The scripts use `clip` when it's installed (`npm i -g @makemyclip/editor`), else `npx -y @makemyclip/editor`, which is slower since every step starts it again. `CLIP="node dist/cli.js"` runs a checkout of this repo.
- **whisper.cpp** with `MAKEMYCLIP_WHISPER_MODEL` pointing at a model file, as in the [README](../../README.md#install-in-30-seconds). The first transcription of a file takes a while; later runs reuse it.
- `clip doctor` checks both, and that FFmpeg can draw text. `clip fonts` says whether Montserrat, which the captions and cards use, is installed.
- Preparing the recording **starts the main timeline over** (`clip timeline new`), so export what's on it first. The timeline lives in the workspace (`$MAKEMYCLIP_WORKSPACE`, or `makemyclip-editor` in your temp folder). Run any script with `--help` for usage.

## Run a recipe

Run it with only the video first:

```bash
docs/examples/talking-head.sh talk.mp4
```

It cuts the pauses, sets the platform up and transcribes, then lists each phrase that's left with its place on the timeline:

```
0-2.018  Stop editing your videos by
2.018-5.255  hand. One command lays the captions, the zooms and the
5.255-7.087  Here is the line that matters
7.087-9.763  Most people skip this step, and
9.763-11.125  Follow for part
```

The times paste straight into the recipe's flags; a zoom needs at least 0.5 s. A word that whisper timed into a pause the cut removed doesn't show in this list, though you still hear it. Then run it again with the ranges you picked and the card text:

```bash
docs/examples/talking-head.sh talk.mp4 --hook 0-2.018 --key 5.255-7.087 --tag 2.018-5.255 \
  --end-card 3 --name "Alex Rivera" --role "Video editor" --handle "@alexedits"
```

The second run makes the same cuts again, so the times still match, and writes `talk-talking-head.mp4` to the current folder. The recipe's `warnings`, such as a zoom cut that found no pause, print as it goes.

Add `--dry-run` to print the recipe plan and skip export. The script still prepares the recording on the main timeline for the preview.

## Cut a short

```bash
docs/examples/short.sh podcast.mp4
```

lists the sentences as `m:ss  #<from>–<to>  <clipId>  <text>`. Pick 15–60 s of whole sentences and pass each as its clip id and word range, in the order the short should play them:

```bash
docs/examples/short.sh podcast.mp4 clip_523f23d1 0 5 clip_d98d354b 6 20 --x 0.4
```

Run this right after listing the sentences so the clip IDs still match. It creates the `short` timeline and writes `podcast-short.mp4`. Pass `--replace` to rebuild an existing `short` timeline. Add `--dry-run` to print the short plan and skip export.

Other `clip timeline short` options pass through. Use `--x 0..1` to keep the speaker in frame, `--aspect 1:1` for a square video, or `--words N` to set the words per caption.

From chat, the same steps use the `apply_recipe` and `make_short` verbs. See the [recipe](../../skills/editor/references/presets.md) and [short](../../skills/editor/references/delivery.md) guides for the commands.
