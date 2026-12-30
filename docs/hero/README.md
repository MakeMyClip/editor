# README hero card

`docs/hero.png` (README and npm page) and `docs/social-preview.jpg` (GitHub's social card) are
made from two parts: `hero.html`, the 2:1 card layout, and a capture of the real browser editor
(`clip ui`) at 1 s: the timeline in a 1000 px viewport, and the monitor in a 1340 px one, which
makes it 700 px wide between the side panels. `pnpm hero` takes the capture and renders both images.

## Rebuild

1. Point a scratch workspace at a short talking-head clip, and build the edit the card shows:

   ```bash
   export MAKEMYCLIP_WORKSPACE=$(mktemp -d)
   cp talk.mp4 "$MAKEMYCLIP_WORKSPACE"
   clip timeline new --width 1280 --height 720
   clip timeline add-media "$MAKEMYCLIP_WORKSPACE/talk.mp4"
   clip timeline silence <clipId>
   clip timeline transcribe
   clip timeline add-text "Working from home, week 3" 1.5 --start 0 --track titles --anchor top-center
   clip timeline captions
   ```

   Use footage you may publish: the card goes in a public README.

2. Build, then run the script in the same shell:

   ```bash
   pnpm build
   pnpm hero
   ```

   It starts the built `clip ui` (which also opens a tab in your default browser: close it), drives Chrome (`$CHROME_PATH` names a different binary),
   captures the monitor and timeline, and writes `docs/hero.png` and `docs/social-preview.jpg`.
   `--out` and `--social` change where they go.

Keep the output path `docs/hero.png`: npm loads the README's images from `HEAD`, so a rename
breaks the npm page until the next release. Change the card's text in `hero.html`.
