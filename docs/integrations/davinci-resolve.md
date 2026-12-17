# AI editing for DaVinci Resolve with Claude

Ask Claude to cut the pauses and repeated takes out of a recording and caption it, then finish the edit in DaVinci Resolve. [MakeMyClip Editor](../../README.md) is free, open source (MIT) and edits on your computer.

It doesn't run inside Resolve or control it. It writes a timeline file that you import.

## Install

In Claude Code:

```text
/plugin marketplace add MakeMyClip/editor
/plugin install makemyclip-editor@makemyclip
```

Transcripts and captions also need whisper.cpp and a model: see [Install](../../README.md#install-in-30-seconds), which covers other MCP clients too.

## Ask

> Cut the repeated takes and the pauses out of talk.mp4, caption it, and export it for DaVinci Resolve as talk.xml with an SRT file.

Claude writes `talk.xml` (the cut) and `talk.srt` (the captions). If you use the CLI, it's `clip timeline export talk.xml`.

## Open it in Resolve

1. **File → Import → Timeline…**, pick `talk.xml`, and keep the default settings.
2. **File → Import → Subtitle…** and pick `talk.srt`.
3. In the Media Pool, right-click the subtitle file and choose **Insert Selected Subtitles to… → Timeline Using Timecode**. The plain **Timeline** option inserts them at the playhead and moves your clips.

## What arrives

Tested with the free DaVinci Resolve 21.2.1 on macOS, using a 1080p, 30 fps test clip:

- Your cuts and gaps, on the same frames
- Cross dissolves and audio crossfades, as transitions on the timeline
- Solid color cards in their color
- Captions on a subtitle track, with their text and timing, in Resolve's subtitle style

The timeline points at your original files, so keep them where they are.

## FCPXML

`clip timeline export talk.fcpxml` also imports, and brings captions in as separate text titles. In the same test, two things came in wrong: the titles sat in the middle of the frame instead of near the bottom, and an orange card turned black. Use the XML above unless you want the titles and will move them yourself.

## Known limits

- Captions lose their look (color, size, position, background). Style the subtitle track in Resolve.
- Where two captions overlap during a cross dissolve, Resolve's subtitle track starts the second one after the first ends.
- The export refuses reframed or zoomed clips (punch-ins and push-ins included), J- and L-cuts, and wipe transitions, as well as speed changes, color adjustments and chroma key. The error names the fix. To keep those, export an mp4.
