# shellcheck shell=bash
# Shared by the example scripts in this folder. Source it; don't run it.

# `clip` when it's installed, else the npm package through npx. Set CLIP to use
# another command, such as CLIP="node dist/cli.js" in a checkout of this repo.
if [[ -n "${CLIP:-}" ]]; then
  read -r -a clip <<<"$CLIP"
elif command -v clip >/dev/null 2>&1; then
  clip=(clip)
else
  clip=(npx -y @makemyclip/editor)
fi

# Print one field of the JSON on stdin: each item on a line for a list, nothing when it's missing.
json_field() {
  node -e '
    let s = "";
    process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const v = JSON.parse(s)[process.argv[1]];
      for (const item of Array.isArray(v) ? v : v === undefined ? [] : [v]) console.log(item);
    });' "$1"
}

# Start the main timeline over with <video>, cut its pauses and transcribe it.
# With a <target> (tiktok, reels, shorts or youtube), also set the canvas, fill
# and loudness for that platform, before any captions are made.
prepare() {
  local video=$1 target=${2:-} id
  echo "== Adding $video" >&2
  "${clip[@]}" timeline new >/dev/null
  id=$("${clip[@]}" timeline add-media "$video" | json_field clipId)
  echo "== Cutting the pauses" >&2
  echo "   removed $("${clip[@]}" timeline silence "$id" | json_field removedSec) s" >&2
  if [[ -n "$target" ]]; then
    echo "== Setting the timeline up for $target" >&2
    "${clip[@]}" timeline target "$target" | json_field warnings >&2
  fi
  echo "== Transcribing (the first run on a file takes a while)" >&2
  "${clip[@]}" timeline transcribe >/dev/null
}

# Print each phrase the cuts left, as "<fromSec>-<toSec>  <text>": the ranges a recipe takes.
list_phrases() {
  local id from to
  "${clip[@]}" timeline show |
    node -e '
      let s = "";
      process.stdin.on("data", (d) => (s += d)).on("end", () => {
        const [track] = JSON.parse(s).tracks;
        for (const c of track?.clips ?? [])
          if (c.kind === "media") console.log(c.id, c.startSec.toFixed(1), c.endSec.toFixed(1));
      });' |
    while read -r id from to; do
      printf '%s-%s  %s\n' "$from" "$to" "$("${clip[@]}" timeline transcribe "$id" </dev/null | json_field text)"
    done
}

# The file name for the export: <video>'s name without its extension, then -<suffix>.mp4.
output_for() {
  local name
  name=$(basename "$1")
  echo "${name%.*}-$2.mp4"
}
