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

check_recording() {
  local usage=$1 arg
  shift
  for arg in "$@"; do
    if [[ "$arg" == -h || "$arg" == --help ]]; then
      printf 'Usage: %s\n' "$usage"
      exit 0
    fi
  done
  if [[ -z ${1:-} ]]; then
    printf 'Usage: %s\n' "$usage" >&2
    exit 1
  fi
  if [[ ! -f "$1" || ! -r "$1" ]]; then
    printf 'Cannot read recording: %s\n' "$1" >&2
    exit 1
  fi
}

# Print one field of the JSON on stdin: each item on a line for a list, nothing when it's missing.
json_field() {
  node -e '
    let s = "";
    process.stdin.setEncoding("utf8").on("data", (d) => (s += d)).on("end", () => {
      if (!s.trim()) return; // the command failed and said why on stderr
      const v = JSON.parse(s)[process.argv[1]];
      for (const item of Array.isArray(v) ? v : v === undefined ? [] : [v]) console.log(item);
    });' "$1"
}

# Start the main timeline over with <video>, cut its pauses and transcribe it.
# With a <target> (tiktok, reels, shorts or youtube), also set the canvas, fill
# and loudness for that platform, before any captions are made.
prepare() {
  local video=$1 target=${2:-} id silence removed
  # A leading -- would be read as a timeline option.
  [[ "$video" != --* ]] || video=./$video
  echo "== Adding $video" >&2
  "${clip[@]}" timeline new >/dev/null
  id=$("${clip[@]}" timeline add-media "$video" | json_field clipId)
  echo "== Cutting the pauses" >&2
  silence=$("${clip[@]}" timeline silence "$id")
  removed=$(json_field removedSec <<<"$silence")
  echo "   removed $removed s" >&2
  if [[ -n "$target" ]]; then
    echo "== Setting the timeline up for $target" >&2
    "${clip[@]}" timeline target "$target" | json_field warnings >&2
  fi
  echo "== Transcribing (the first run on a file takes a while)" >&2
  "${clip[@]}" timeline transcribe >/dev/null
}

prepare_recipe() {
  local video=$1 arg
  shift
  for arg in "$@"; do
    if [[ "$arg" == --timeline || "$arg" == --timeline=* ]]; then
      printf 'Remove --timeline. This example prepares and exports the main timeline.\n' >&2
      return 1
    fi
  done
  prepare "$video" "${TARGET:-tiktok}"
}

# Print each phrase the cuts left, as "<fromSec>-<toSec>  <text>": the ranges a recipe takes.
list_phrases() {
  local id from to transcript text
  "${clip[@]}" timeline show |
    node -e '
      let s = "";
      process.stdin.setEncoding("utf8").on("data", (d) => (s += d)).on("end", () => {
        if (!s.trim()) return;
        const [track] = JSON.parse(s).tracks;
        // To the millisecond: within the 1 ms a preset range may overrun a clip.
        const ms = (sec) => Math.round(sec * 1000) / 1000;
        for (const c of track?.clips ?? [])
          if (c.kind === "media") console.log(c.id, ms(c.startSec), ms(c.endSec));
      });' |
    while read -r id from to; do
      transcript=$("${clip[@]}" timeline transcribe "$id" </dev/null)
      text=$(json_field text <<<"$transcript")
      printf '%s-%s  %s\n' "$from" "$to" "$text"
    done
}

edit_or_preview() {
  local arg
  for arg in "$@"; do
    if [[ "$arg" == --dry-run ]]; then
      "${clip[@]}" timeline "$@"
      # The preview leaves no edit for the rest of the script to export.
      exit 0
    fi
  done
  "${clip[@]}" timeline "$@" | json_field warnings >&2
}

# The file name for the export: <video>'s name without its extension, then -<suffix>.mp4.
output_for() {
  local name=${1##*/}
  local output=${name%.*}-$2.mp4
  [[ "$output" != --* ]] || output=./$output
  printf '%s\n' "$output"
}
