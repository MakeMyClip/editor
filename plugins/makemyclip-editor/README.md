# MakeMyClip Editor

Edit videos by chatting with Claude. The plugin teaches Claude to use MakeMyClip Editor, a free, open-source (MIT) video editor that runs on your computer: remove silence and repeated takes, cut by transcript and add captions, then render an mp4 (vertical too) or hand the cut to Final Cut Pro, DaVinci Resolve or Premiere Pro. A cut reframed to another shape exports as mp4 only. It uses no generative AI.

## Try it

- "Cut the repeated takes and the pauses out of talk.mp4, caption it, and give me a DaVinci Resolve project."
- "Make talk.mp4 vertical for TikTok, with word-highlight captions and even loudness."
- "Trim demo.mp4 to 0:12–0:48 and add a title card that says Release 2.0."
- "Turn the best minute of podcast.mp4 into a captioned short."

Claude edits a timeline file, and each timeline edit can be undone. Keep your recordings where they are: the timeline points to them. Transcript edits and captions need whisper.cpp and a model, which you install once.

## What it runs on your computer

- The `@makemyclip/editor` command-line tool from npm, started with `npx`. Its source is in [MakeMyClip/editor](https://github.com/MakeMyClip/editor).
- FFmpeg. The npm package downloads a build for your platform from the ffmpeg-static project's GitHub releases when it installs. Set `MAKEMYCLIP_FFMPEG_PATH` to use your own.
- whisper.cpp, only for transcripts and captions, and only if you installed it and a model yourself.

It needs Node 24 or later on macOS, Windows or Linux. On Linux, the downloaded FFmpeg can't draw captions and titles. Install one that can, such as apt's, and set `MAKEMYCLIP_FFMPEG_PATH` to it (`/usr/bin/ffmpeg`).

## Your data

The editor needs no account or API key, has no telemetry, and doesn't upload your video. Claude sees what the editor's commands return, such as file details, transcripts and preview frames, as part of your conversation. Working files, including the timeline and any video you don't save elsewhere, go in `makemyclip-editor` in the system temporary folder, which your computer may clear. Set `MAKEMYCLIP_WORKSPACE` to keep them in a folder you choose.

## Help

Ask Claude to run the editor's `doctor` check if something is missing. For setup, the full guide and common questions, see the [project README](https://github.com/MakeMyClip/editor#readme). Report a problem in [GitHub issues](https://github.com/MakeMyClip/editor/issues).
