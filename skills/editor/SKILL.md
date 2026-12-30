---
name: editor
description: Local, open-source video editor that agents drive with FFmpeg and whisper.cpp. Use when the user wants to edit a video file - cut out silence, pauses or dead air; remove repeated takes or cut words using the transcript; add captions or subtitles; make a vertical 9:16 (Shorts, Reels, TikTok), square or 4:5 version, or get a video ready for TikTok, Reels, Shorts or YouTube; cut clips or shorts from a long video or podcast; even out the volume (loudness normalization); trim, split, join or crossfade clips; add text, title cards or zoom; clean up a talking-head video, screen recording, tutorial or podcast; render an mp4; or export the cut to Final Cut Pro, DaVinci Resolve or Premiere Pro (FCPXML / XML). Runs offline with no API key; every timeline edit can be undone; no generative AI.
license: MIT
compatibility: Requires Node 24+. FFmpeg is downloaded by the ffmpeg-static install script when the package installs, unless install scripts are blocked or skipped; if it is missing, run `npm cache npx rm --force`, then rerun npx with --allow-scripts=ffmpeg-static, install FFmpeg, or override with MAKEMYCLIP_FFMPEG_PATH. Transcription (transcript cuts, retakes, captions) needs a user-installed whisper.cpp and a model file set in MAKEMYCLIP_WHISPER_MODEL.
metadata:
  author: makemyclip
  homepage: https://github.com/MakeMyClip/editor
  runtime: node
  install: npx skills add MakeMyClip/editor
---

# MakeMyClip Editor

Use this skill to edit local video files. For transcription alone, use a speech-to-text tool. Thumbnail-only image work and live streaming are outside this skill.

## Start with the source

Run the CLI with Node 24 or later. The first run downloads the package and, when install scripts are allowed, FFmpeg. If FFmpeg is missing because its install script was blocked (npm 12 does this), run `npm cache npx rm --force`, then `npx -y --allow-scripts=ffmpeg-static @makemyclip/editor doctor`; without the first command, `npx` reuses the install that has no FFmpeg. Installing FFmpeg or setting `MAKEMYCLIP_FFMPEG_PATH` also works. Editing runs locally without an API key, global install or MCP setup.

```bash
npx -y --allow-scripts=ffmpeg-static @makemyclip/editor ingest "talk.mp4"
```

Read the JSON for the duration, dimensions, frame rate, audio streams and media ID. Check these before choosing cut times, placing overlays or mixing audio. Quote file paths and replace placeholders with actual values.

If the user wants to see what the editor does, or has no footage to try it on, offer a sample edit. It uses drawn speakers and tones instead of real footage, and needs no whisper.cpp.

```bash
npx -y --allow-scripts=ffmpeg-static @makemyclip/editor demo --no-ui
```

It prints each edit with the matching `clip` command, then the path of the mp4. The sample has its own temporary workspace, named on the first line of output. Set `MAKEMYCLIP_WORKSPACE` to that folder to inspect or change the sample. Without `--no-ui`, the demo opens the browser editor and keeps running until it is stopped.

Run `npx -y @makemyclip/editor doctor` if the user asks about setup or a command reports a missing binary, filter, model, font or workspace. Transcript edits and speech captions require whisper.cpp and a local model file specified by `MAKEMYCLIP_WHISPER_MODEL`.

## Choose the edit

For a single operation such as trimming a file, use the direct command. It returns a new file. Verify each edit with `npx -y @makemyclip/editor preview <output> <atSec>` and inspect the JPEG.

For an assembled video, use the timeline. The CLI and browser UI edit the same composition. Run `npx -y @makemyclip/editor timeline show` first and keep existing edits unless the user wants a new cut.

Read the relevant guides before running the commands. Resolve these links relative to this skill's directory.

| Task | Guide |
| --- | --- |
| Probe, trim, split, join, crossfade, add text or audio, remove silence, build a highlight reel, preview or render a file | [Direct file edits](references/file-edits.md) |
| Crop, rotate, scale, adjust color or volume, change speed, add overlays, zoom, add title cards or timed cues, key a background or stabilize video | [Picture, sound and text effects](references/effects.md) |
| Assemble clips, transcribe, cut pauses, words or retakes, make J-cuts or L-cuts, check edits or open the local UI | [Timeline editing](references/timeline.md) |
| Burn in speech captions, highlight words, style subtitles or fix missing glyphs | [Speech captions and fonts](references/captions.md) |
| Add punch-ins, name tags, hooks or end cards, or apply a starter recipe | [Editing presets and recipes](references/presets.md) |
| Reframe, normalize loudness, cut shorts, prepare a platform version or export to Final Cut Pro, DaVinci Resolve or Premiere Pro | [Framing, shorts and export](references/delivery.md) |

## Check the cut

Prefix each `timeline` command with `npx -y @makemyclip/editor`.

1. Inspect what's playing with `timeline at <sec>` and `timeline frame <sec>`. Use clip IDs from the current timeline.
2. Finish cuts before adding captions or presets. If a cut comes later, the text follows it, so remake the captions only if the `warnings` say to. After a cut, check the new clip IDs and transcript before editing more words.
3. Run `timeline check` before exporting. If it returns a contact sheet, inspect the file at `sheet.path`. Listen at flagged joins for clicks or clipped words.
4. Export a finished video with `timeline export <output.mp4>`. Choose an unused path unless the user asked to overwrite a file. For an editable project, check the export limitations in the delivery guide first. Keep the original media in place.

## Safety and recovery

Relative CLI input paths resolve from the current directory. The UI and MCP server restrict paths to the workspace. Set `MAKEMYCLIP_WORKSPACE` to choose a workspace. The CLI defaults to the `makemyclip-editor` folder in the system temporary directory. The editor passes arguments directly to FFmpeg without shell interpolation.

For timeline history, use `timeline log`, `timeline undo` and `timeline redo`. For file operations, inspect the log in `$MAKEMYCLIP_WORKSPACE/session.json`. Take a snapshot before an uncertain edit and undo it if the result is wrong.

```bash
npx -y @makemyclip/editor snapshot [<label>]            # Save the current session as <label>.json (default: snap-<N>)
npx -y @makemyclip/editor undo [<snapshotLabel>]        # Pop the last op, OR restore a named snapshot
npx -y @makemyclip/editor inspect [<limit>]             # Show recent ops with one-line summaries
npx -y @makemyclip/editor delete <id> [<removeFile>]    # Remove an op (and optionally unlink its output file)
```

## Install

Install the standalone skill with the skills CLI.

```bash
npx skills add MakeMyClip/editor
```

For the Claude Code plugin, run `/plugin marketplace add MakeMyClip/editor` and then `/plugin install makemyclip-editor@makemyclip`. For the Antigravity plugin, run `agy plugin install https://github.com/MakeMyClip/editor`.

## License

MIT. See [LICENSE](https://github.com/MakeMyClip/editor/blob/main/LICENSE).
