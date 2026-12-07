# Example gallery

Examples of editing presets, caption styles, split edits, and starter recipes on synthetic footage with hand-written transcripts. Frame times are rounded to a tenth of a timeline second.

The examples use a 1080×1920 timeline that fills the frame (`--fit cover`), with the host's 12-second recording on it; the split edits use two trimmed clips. Under each still are the CLI commands for that edit. They show how to run it on your own transcribed recording: the times fit the sample's lines, so take yours from `clip timeline transcribe`. Captions, recipes and speech-timed split edits need a stored transcript.

Zoom presets, caption styles and recipes also have a clip of the edit playing under the still: cut from an mp4 export of it, at 15 fps and without sound. The split edits have none, since they change only what you hear.

Run `pnpm gallery` to rebuild the page, all stills and clips locally or `pnpm gallery <name>` to rebuild the page and one entry. Rendering needs static Montserrat fonts and FFmpeg with the `drawtext` filter. Animated entries also need the `libwebp_anim` encoder. Set `MAKEMYCLIP_FFMPEG_PATH` if your default FFmpeg lacks them.

## Zoom presets

### punch-in

Cut to a tighter frame of the same shot for a stretch, then cut back to the wide frame.

![punch-in](gallery/punch-in.jpg)

![punch-in playing](gallery/punch-in.webp)

```bash
clip timeline preset punch-in 6.8 9.4
```

### push-in

A slow, smooth zoom in over a stretch, then a cut back to the wide frame.

![push-in](gallery/push-in.jpg)

![push-in playing](gallery/push-in.webp)

```bash
clip timeline preset push-in 0.3 2.85
```

### pull-back

Cut in tight, then zoom out smoothly to the wide frame.

![pull-back](gallery/pull-back.jpg)

![pull-back playing](gallery/pull-back.webp)

```bash
clip timeline preset pull-back 3.1 6.2
```

## Author cards

### name-tag

The speaker's name in white and their role in yellow, each on a dark box over the picture, at the safe side just above the caption line.

The first frame shows the tag by itself. The second shows the same tag above the captions.

![name-tag](gallery/name-tag.jpg)

```bash
clip timeline captions --style bold-yellow
clip timeline preset name-tag 0.3 2.6 --name 'Alex Rivera' --role 'Founder, Northwind'
```

### end-card

A full-frame dark card after the picture: the name in white, a handle in yellow and a call to action in gray, centered.

The first time is where the picture ends (`durationSec` in `clip timeline show`), not the last word, and the second adds how long the card plays: here 3 s.

![end-card](gallery/end-card.jpg)

```bash
clip timeline preset end-card 12 15 --name 'Alex Rivera' --handle @alexrivera --cta 'Follow for part 2'
```

## Hook titles

### hook-title

The opening line in big white capitals with a black outline, at the top of the frame just below the feeds' top bar.

The first frame shows the hook by itself. The second shows it with the captions and a name tag over the same seconds.

![hook-title](gallery/hook-title.jpg)

```bash
clip timeline captions --style bold-yellow
clip timeline preset hook-title 0 2.6 --text 'Stop editing your videos by hand'
clip timeline preset name-tag 0.3 2.6 --name 'Alex Rivera' --role 'Founder, Northwind'
```

### hook-card

The opening line in big yellow capitals on dark boxes, centered a little above the middle of the frame.

The first frame shows the hook by itself. The second shows it with the captions and a name tag over the same seconds.

![hook-card](gallery/hook-card.jpg)

```bash
clip timeline captions --style bold-yellow
clip timeline preset hook-card 0 2.6 --text 'Stop editing your videos by hand'
clip timeline preset name-tag 0.3 2.6 --name 'Alex Rivera' --role 'Founder, Northwind'
```

## Split edits

### split-edit

J-cut or L-cut: the next shot's sound starts under the current picture, or the current sound runs on under the next shot.

A is the host, trimmed to its first 6.5 s. B is the guest, trimmed to start at 2 s of its recording. The clips have transcripts and meet at 6.5 s on the timeline. Replace `GUEST_CLIP_ID` with the incoming clip ID from `clip timeline show`. Run the first command for the top row or the second for the bottom row. The labels identify the picture and whose tone is playing.

![split-edit](gallery/split-edit.jpg)

```bash
clip timeline split-edit GUEST_CLIP_ID L
clip timeline split-edit GUEST_CLIP_ID J
```

## Caption styles

### bold-yellow

Captions in heavy yellow letters with a black outline and shadow, up to 3 words at a time, no box.

![bold-yellow](gallery/bold-yellow.jpg)

![bold-yellow playing](gallery/bold-yellow.webp)

```bash
clip timeline captions --style bold-yellow
```

### clean-box

Captions in white on a dark box, up to 5 words at a time, sentence case.

![clean-box](gallery/clean-box.jpg)

![clean-box playing](gallery/clean-box.webp)

```bash
clip timeline captions --style clean-box
```

### word-highlight

Captions in white capitals with a black outline, up to 3 words at a time, the word being spoken in yellow.

![word-highlight](gallery/word-highlight.jpg)

![word-highlight playing](gallery/word-highlight.webp)

```bash
clip timeline captions --style word-highlight
```

### sentence-highlight

Captions in white sentence case with a black outline, up to 3 words at a time, the word being spoken in yellow.

![sentence-highlight](gallery/sentence-highlight.jpg)

![sentence-highlight playing](gallery/sentence-highlight.webp)

```bash
clip timeline captions --style sentence-highlight
```

### word-box

Captions in white capitals, up to 3 words at a time, the word being spoken on a colored box.

![word-box](gallery/word-box.jpg)

![word-box playing](gallery/word-box.webp)

```bash
clip timeline captions --style word-box
```

### one-word

One big word at a time in white capitals with a black outline, popping in as it is spoken.

![one-word](gallery/one-word.jpg)

![one-word playing](gallery/one-word.webp)

```bash
clip timeline captions --style one-word
```

## Starter recipes

### talking-head

A slow push-in on the hook, a punch-in on the key line, bold yellow captions, a name tag and an end card.

![talking-head](gallery/talking-head.jpg)

![talking-head playing](gallery/talking-head.webp)

```bash
clip timeline recipe talking-head --hook 0.3-2.85 --key 6.8-9.4 --tag 3.1-6.2 --end-card 3 --name 'Alex Rivera' --role 'Founder, Northwind' --handle @alexrivera --cta 'Follow for part 2'
```

### explainer

A pull-back that opens on a detail and widens at the reveal, captions on a dark box, a name tag and an end card.

![explainer](gallery/explainer.jpg)

![explainer playing](gallery/explainer.webp)

```bash
clip timeline recipe explainer --reveal 3.1-6.2 --tag 0.3-2.6 --end-card 3 --name 'Alex Rivera' --role 'Founder, Northwind' --handle @alexrivera --cta 'Follow for part 2'
```

### word-pop

A punch-in on the hook and on the key line, one big word at a time, and an end card. No name tag, since one-word captions sit where it goes.

![word-pop](gallery/word-pop.jpg)

![word-pop playing](gallery/word-pop.webp)

```bash
clip timeline recipe word-pop --hook 0.3-2.85 --key 6.8-9.4 --end-card 3 --name 'Alex Rivera' --handle @alexrivera --cta 'Follow for part 2'
```
