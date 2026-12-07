#!/usr/bin/env bash
# A vertical short cut from a long recording: whole sentences you pick, cut at
# the pauses, filled to 9:16, captioned and evened out to -14 LUFS.
#
#   docs/examples/short.sh podcast.mp4
#     Cuts the pauses and transcribes the recording, then lists its sentences as
#     "m:ss  #<from>–<to>  <clipId>  <text>". Pick 15–60 s of whole sentences.
#
#   docs/examples/short.sh podcast.mp4 <clipId> <from> <to> [<clipId> <from> <to> …] [--x 0.3]
#     Makes the short from those word ranges, in the order given, and exports
#     podcast-short.mp4. It works on the timeline the first run left, so run it
#     right after that one: clip ids change each time the recording is added.
#
# Other `clip timeline short` options pass through, such as --x 0..1 to keep the
# speaker in frame, --aspect 1:1 or --words N. Pass --replace to rebuild the
# existing `short` timeline, or --dry-run to print the plan and skip export.
# Needs whisper.cpp with MAKEMYCLIP_WHISPER_MODEL set.
set -euo pipefail
# shellcheck source-path=SCRIPTDIR source=common.sh
source "$(dirname "$0")/common.sh"

check_recording 'short.sh <video> [<clipId> <from> <to> … [options]]' "$@"
video=$1
shift

if [[ $# -eq 0 ]]; then
  prepare "$video"
  echo "== Sentences (m:ss  #from–to  clipId  text)" >&2
  "${clip[@]}" timeline transcribe --sentences
  printf 'Now run: %q %q <clipId> <from> <to> [<clipId> <from> <to> …]\n' "$0" "$video" >&2
  exit 0
fi

echo "== Making the short" >&2
edit_or_preview short short "$@"
output=$(output_for "$video" short)
echo "== Exporting $output" >&2
"${clip[@]}" timeline --timeline short export "$output" >/dev/null
echo "$output"
