# Editing presets and recipes

Run each `timeline` command with `npx -y @makemyclip/editor` in front of it.

## Zoom presets

For a common editing move, use a preset instead of working out cuts and zoom values: `timeline preset <name> <fromSec> <toSec>` applies it over that stretch of the timeline. `punch-in` cuts to a tighter frame and back (zoom 1.3), `push-in` zooms in slowly and then cuts back (to 1.15), and `pull-back` cuts in tight and zooms out to the wide frame (from 1.4); `--scale` sets how tight. Each cut moves onto an existing cut within 0.2 s, else into the middle of the longest pause the audio shows within 0.5 s, and the warnings name a cut that found none. A moving zoom (push-in, pull-back) fills the frame, so on a timeline that shows the whole picture (fit contain, the `timeline new` default, or fit blur) it sets its range to cover and cuts at both ends.

Take the times from `timeline transcribe --sentences`. The range must lie on one source: one clip, or the pieces a silence or word cut left of it. `timeline presets` lists the catalog, and `timeline presets <name>` gives when to use one, its rule and defaults; read it before the first use.

Lay presets one after another (a push-in on the hook, a punch-in on the key line, a pull-back at the reveal) to script a short, and look at each with `timeline frame <sec>`. Each is one edit that `timeline undo` reverses. A moving zoom (push-in, pull-back) exports as mp4; the editor-project export refuses it.

Over MCP, it's the `apply_preset` verb in `timeline_edit`. To show the user what a preset, caption style or recipe looks like before picking one, link the example gallery: https://github.com/MakeMyClip/editor/blob/main/docs/gallery.md

## Name tags and end cards

To say who is talking, add a name tag: `timeline preset name-tag <fromSec> <toSec> --name "<name>" [--role "<role>"]` shows the name in white and the role in yellow, each on a dark box, at the safe side just above the caption line, over that stretch. Show it once per speaker, when they first talk, long enough to read both lines.

To close the video, `timeline preset end-card <fromSec> <toSec> --name "<name>" [--handle "<@handle>"] [--cta "<call to action>"]` adds a dark full-frame card after the picture with the lines centered on it. Its `fromSec` is where the picture ends (`durationSec` in `timeline show`), and the card has no sound and makes the video `toSec − fromSec` longer. Take the name, role, handle and call to action from the user; never make them up.

The lines go on a `cards` text track above the picture, which `timeline captions` leaves alone. They're sized for a canvas 1080 px on its short side and scale with it, in Montserrat where it's installed, else the system bold; `--font-family` sets another font for every line. A line too wide for the safe area is drawn smaller, and the `warnings` say so. They also warn when a name tag sits at the height of other text, such as one-word captions, which go where the tag does.

Cards are placed in pixels, so after a `timeline reframe`, remove them and add them again. After a cut, trim or move they follow the picture under them, and removing an end card's background removes its lines. Each card is one edit that `timeline undo` reverses. Over MCP, it's `apply_preset` with `name`, `role`, `handle`, `cta` and `fontFamily`.

## Hook titles

To open a short on its hook, add a hook title over its first seconds: `timeline preset hook-title <fromSec> <toSec> --text "<hook>"` shows it in big white capitals with a black outline at the top of the frame, below the feeds' top bar; `timeline preset hook-card <fromSec> <toSec> --text "<hook>"` shows it in yellow capitals on dark boxes, a little above the middle. Put it over the first 2–3 s, from 0, while the opening line is said, and keep it short: about 8 words, fewer for a hook card, which covers the middle of the picture. Take the hook's words from the user; never write one yourself.

The text wraps into up to three balanced lines, and a line break (`\n` over MCP) sets where a line ends; a hook too long for three lines is drawn smaller, and the `warnings` say so. Hooks go on a `hooks` text track above the picture, apart from the `cards` track; the hook card sits above where a name tag goes when the frame has room for both, so a hook and a name tag can show at once. The `warnings` name other text a hook meets, such as one-word captions under a hook card. They're sized like the cards, scaling with the short side, with the same font fallback (`--font-family` for another font).

Hooks are placed in pixels, so after a `timeline reframe`, remove them and add them again. After a cut, trim or move they follow the picture under them, so a cut in the opening shortens the hook. One over two clips that you then move apart stays where it was, and the `warnings` name it. Each hook is one edit that `timeline undo` reverses. Over MCP, it's `apply_preset` with `text` and `fontFamily`.

## Starter recipes

Use a starter recipe to apply a fixed set of presets as one edit after cutting. `timeline recipe talking-head --hook <from>-<to> --key <from>-<to> --tag <from>-<to> --end-card <sec> --name "<name>" [--role "<role>"] [--handle "<@handle>"] [--cta "<call to action>"] [--font-family "<family>"]` adds a push-in on the hook, a punch-in on the key line, `bold-yellow` captions, a name tag over the tag range, and an end card for the duration you give.

`explainer` uses `--reveal` and `--tag` for a pull-back, `clean-box` captions, a name tag, and an end card.

`word-pop` uses `--hook` and `--key` for two punch-ins, `one-word` captions, and an end card.

`timeline presets` lists the recipes, and `timeline presets <recipe>` shows its steps and required inputs. Find the line and its word indices with `timeline transcribe --sentences`, then read the first word's `startSec` and the last word's `endSec` with `timeline transcribe <clipId>`, using `timeline show` to find and transcribe the following clips from the same source if the line spans a cut. Over MCP, `timeline_transcript` without `clipId` gives each sentence's `startSec` and `endSec` directly. Take card text and the end card duration from the user.

The recipe replaces the default caption track's captions using the stored transcripts. `--dry-run` reports the planned zoom and card ranges and the caption count. If a beat fails, the error names it and the timeline stays as it was. One `timeline undo` reverses the recipe.

Over MCP, use `apply_recipe` in `timeline_edit` with each range as an object with `fromSec` and `toSec` and the end card duration as `endCardSec`.
