# Example gallery

What each editing preset, caption style and starter recipe does, on a synthetic 1080×1920 talking video with a hand-written transcript. Under each still is the command that made it; the times on the frames are timeline seconds. Remake the stills with `pnpm gallery` after changing a preset, or `pnpm gallery <name>` for one.

## Zoom presets

### punch-in

Cut to a tighter frame of the same shot for a stretch, then cut back to the wide frame.

![punch-in](gallery/punch-in.jpg)

```bash
clip timeline preset punch-in 6.8 9.4
```

### push-in

A slow, smooth zoom in over a stretch, then a cut back to the wide frame.

![push-in](gallery/push-in.jpg)

```bash
clip timeline preset push-in 0.3 2.85
```

### pull-back

Cut in tight, then zoom out smoothly to the wide frame.

![pull-back](gallery/pull-back.jpg)

```bash
clip timeline preset pull-back 3.1 6.2
```

## Author cards

### name-tag

The speaker's name in white and their role in yellow, each on a dark box over the picture, at the safe side just above the caption line.

![name-tag](gallery/name-tag.jpg)

```bash
clip timeline preset name-tag 3.1 6.2 --name "Alex Rivera" --role "Founder, Northwind"
clip timeline captions --style bold-yellow
```

### end-card

A full-frame dark card after the picture: the name in white, a handle in yellow and a call to action in gray, centered.

![end-card](gallery/end-card.jpg)

```bash
clip timeline preset end-card 12 15 --name "Alex Rivera" --handle @alexrivera --cta "Follow for part 2"
```

## Split edits

### split-edit

J-cut or L-cut: the next shot's sound starts under the current picture, or the current sound runs on under the next shot.

A is the host's recording and B the guest's, cut together at 6.5 s; each row is one split edit on that cut. The frames show the picture, and the labels say whose sound plays.

![split-edit](gallery/split-edit.jpg)

```bash
clip timeline split-edit guest L
clip timeline split-edit guest J
```

## Caption styles

### bold-yellow

Captions in heavy yellow letters with a black outline and shadow, up to 3 words at a time, no box.

![bold-yellow](gallery/bold-yellow.jpg)

```bash
clip timeline captions --style bold-yellow
```

### clean-box

Captions in white on a dark box, up to 5 words at a time, sentence case.

![clean-box](gallery/clean-box.jpg)

```bash
clip timeline captions --style clean-box
```

### word-highlight

Captions in white capitals with a black outline, up to 3 words at a time, the word being spoken in yellow.

![word-highlight](gallery/word-highlight.jpg)

```bash
clip timeline captions --style word-highlight
```

### word-box

Captions in white capitals, up to 3 words at a time, the word being spoken on a colored box.

![word-box](gallery/word-box.jpg)

```bash
clip timeline captions --style word-box
```

### one-word

One big word at a time in white capitals with a black outline, popping in as it is spoken.

![one-word](gallery/one-word.jpg)

```bash
clip timeline captions --style one-word
```

## Starter recipes

### talking-head

A slow push-in on the hook, a punch-in on the key line, bold yellow captions, a name tag and an end card.

![talking-head](gallery/talking-head.jpg)

```bash
clip timeline recipe talking-head --hook 0.3-2.85 --key 6.8-9.4 --tag 3.1-6.2 --end-card 3 --name "Alex Rivera" --role "Founder, Northwind" --handle @alexrivera --cta "Follow for part 2"
```

### explainer

A pull-back that opens on a detail and widens at the reveal, captions on a dark box, a name tag and an end card.

![explainer](gallery/explainer.jpg)

```bash
clip timeline recipe explainer --reveal 3.1-6.2 --tag 0.3-2.6 --end-card 3 --name "Alex Rivera" --role "Founder, Northwind" --handle @alexrivera --cta "Follow for part 2"
```

### word-pop

A punch-in on the hook and on the key line, one big word at a time, and an end card. No name tag, since one-word captions sit where it goes.

![word-pop](gallery/word-pop.jpg)

```bash
clip timeline recipe word-pop --hook 0.3-2.85 --key 6.8-9.4 --end-card 3 --name "Alex Rivera" --handle @alexrivera --cta "Follow for part 2"
```
