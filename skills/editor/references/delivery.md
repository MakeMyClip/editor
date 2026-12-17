# Framing, shorts and export

Run each `timeline` command with `npx -y @makemyclip/editor` in front of it.

## Reframe a timeline or clip

To make a vertical (9:16), square (1:1) or feed (4:5) version, run `timeline reframe 9:16`. It changes the canvas shape, keeping its short side (1920x1080 becomes 1080x1920), and fills it: `--fit cover` (the default) crops what overflows, `--fit contain` shows the whole picture with bars, and `--fit blur` shows the whole picture over a blurred, darkened copy of itself instead of bars (a landscape clip in 9:16, or a phone video in `reframe 16:9`). Look at `timeline frame <sec>` first to see where the speaker is, then pass `--x` (0 shows the left edge of the source, 0.5 the center, 1 the right edge; `--y` likewise, top to bottom) to keep them in frame. `--x` sets every media clip on the timeline now; clips added later start centered.

To frame one clip differently, run `timeline framing <clipId> --x 0.3` (also `--scale` 1–4 to punch in, `--fit cover|contain|blur|inherit`, `--reset`; over blurred fill, zoom and position move the sharp picture and the blur stays put). Check with `timeline frame <sec>` after; the `timeline check` contact sheet shows the source frames, not the crop.

Captions keep their size, since the short side doesn't change. Each is one edit that `timeline undo` reverses. A reframed cut exports as mp4; the editor-project export refuses it.

## Normalize loudness

To even out the volume of the exported mp4, run `timeline loudness -14` (YouTube, Shorts, Reels, TikTok) or `-16` (podcasts); `off` turns it off. Export then measures the finished mp4 and normalizes it to that integrated loudness in a second pass (EBU R128, true peak at most -1.5 dBTP), and reports `loudness` with the measured before and after values.

`mode: dynamic` means loudnorm couldn't apply one gain (steady or very short audio, a wide loudness range, or peaks); `skipped` means the audio was silent or too short to measure. It's one setting on the timeline that `timeline undo` reverses, it applies to the mp4 only, and it doesn't even out clips recorded at different levels.

## Prepare a platform version

To get a video ready for one platform, run `timeline target tiktok|reels|shorts|youtube` once the cutting is done, instead of `reframe` and `loudness` by hand. It's one edit that `timeline undo` reverses.

TikTok, Reels and Shorts get a 1080x1920 canvas with a picture of another shape cropped to fill it (`--x` keeps the speaker in frame, as with `reframe`); YouTube gets 1920x1080 with blurred fill, showing a picture of another shape whole over a blurred copy of itself instead of bars. Clips with a fit or zoom of their own keep it; a clip with a moving zoom that takes its fit from the canvas stops `target youtube`, and the error gives the `framing` command that fixes it. It also sets the frame rate the platform asks for (YouTube and Shorts: the recorded rate; Reels: at least 30 fps, and 29.97 counts; TikTok: unchanged) and -14 LUFS, the editor's level, since no platform publishes one.

Its `warnings` name what it can't fix: a video longer than the platform takes (TikTok 60 min, Shorts 3 min, Reels 3 min to reach new audiences and 20 min at most, YouTube 15 min without a verified account and 12 h at most); a frame rate it kept because a source's rate is unknown, the sources disagree, a clip would last about a frame or less at the lower rate, or export would drop a still image at it; and text made for the old canvas, which keeps its size and settings: make the captions again after it, and check titles and cards. `timeline targets` lists the targets, and `timeline targets <name>` gives each value with the page it comes from and the date it was read; read it when the user asks why.

The target isn't saved on the timeline, so run it again after later edits to re-check the length. Over MCP, it's the `set_target` verb in `timeline_edit`.

## Cut a short from a recording

To cut vertical shorts out of a long recording, transcribe it and make the cuts you want everywhere (pauses, retakes) on the main timeline first, then read `timeline transcribe --sentences`, pick each moment as whole sentences and run `timeline short <id> <clipId> <fromIndex> <toIndex>` with their word indices, where `<id>` is a new name such as `best-1`. Pick whole sentences, 15–60 s in all; you choose the moments, the editor doesn't score them.

The short is a timeline of its own, cut from main's clips (main's cuts carry in, main itself doesn't change): it cuts each edge inside the pause the audio shows there, keeping 0.1 s of room tone, so it never keeps the next sentence's first syllable, fills a 9:16 frame, sets -14 LUFS and burns in captions. More `<clipId> <from> <to>` triples join several moments in the order given, so a later line can open the short as its hook.

Options: `--x 0..1` to keep the speaker in frame, `--aspect 1:1|4:5`, `--words N` per caption, `--no-captions`, `--loudness <LUFS|off>`, `--source <timeline>`, `--dry-run` (prints the pieces), `--replace` to rebuild it. Its `warnings` name a range that starts or ends mid-sentence (widen it to the sentence's edge unless the cut is meant) and an edge with no clear pause in the audio (music under the speech, or no break), which follows the transcript instead: look at that edge or listen to it.

Choose `--layout crop` (default), `--layout blur` for the whole picture over blurred fill, or `--layout split --bottom camera-b.mp4 --offset 0.5` for two stacked recordings. Over MCP use `layout: "split"`, `bottomPath: "camera-b.mp4"` and `offsetSec: 0.5`. The bottom follows every cut at the original source time plus the offset in seconds (default zero). Check the full padded range with `--dry-run`. If the second recording runs short, adjust the offset or select a shorter range. Audio and captions come from the top recording. Preview frames and export MP4 to preserve the stack.

Every other command works on a short with `--timeline <id>`: look at it with `timeline --timeline best-1 frame 3 check.jpg`, adjust with `timeline --timeline best-1 reframe 9:16 --x 0.3`, and render it with `timeline --timeline best-1 export best-1.mp4` (`timeline export --all <dir>` renders every short as `<dir>/<id>.mp4`). `timeline list` shows every timeline, `timeline --timeline best-1 undo` takes the short apart, and `timeline delete best-1` removes it.

Over MCP, it's the `make_short` verb in `timeline_edit` with `timeline` set to the new id; every timeline tool takes `timeline`, and `timeline_show` lists them all.

## Export to Final Cut Pro, DaVinci Resolve or Premiere Pro

To hand the cut to an editor app, export the timeline as an editor project instead of a render. `timeline export cut.fcpxml` (or `--format fcpxml`) writes FCPXML 1.10 for Final Cut Pro; `timeline export cut.xml` (or `--format xmeml`) writes Final Cut Pro 7 XML for Premiere Pro and DaVinci Resolve. Premiere doesn't import FCPXML, so use `xmeml` for it.

Use `xmeml` for Resolve too: Resolve opens FCPXML, but puts its captions mid-frame and can turn a colored card black. Offer FCPXML there only when the user needs the caption font and color carried over (its titles then have to be moved down in Resolve), or both of two captions that overlap in a cross dissolve (the `.srt` import starts the second after the first ends). In Resolve, import the `.srt` with File → Import → Subtitle, then right-click it in the Media Pool and choose Insert Selected Subtitles to → Timeline Using Timecode.

Both reference the source files by absolute path (nothing is copied, so keep the sources where they are), place camera files by their start timecode, and keep the mp4's timing: clips, gaps, fades, volume, fade/dissolve transitions (as cross dissolves) and black or colored cards. Text over the picture becomes titles in FCPXML; in the FCP7 XML it goes to `.srt` caption files next to the XML, since Premiere drops that format's titles.

What the file can't hold — speed, color adjustments, chroma key, a reframe's fill (cover or blurred), zoom or position (set the timeline to `--fit contain` and reset clip framing to carry it), rotation, wipe/slide/circle transitions, audio-only tracks, media on two tracks, split edits (J- and L-cuts), a frame rate editors don't offer — is refused with the fix to make; what it holds only in part (text styling, caption boxes) is listed in the output's `notes`.
