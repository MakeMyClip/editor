#!/usr/bin/env bash
# The word-pop starter recipe on your own recording: a punch-in on the hook and
# on the key line, one big word at a time and an end card, exported as a
# vertical mp4.
#
#   docs/examples/word-pop.sh talk.mp4
#     Cuts the pauses, sets the timeline up for TikTok and transcribes it, then
#     lists each phrase with its times. Pick the hook and the key line from that
#     list.
#
#   docs/examples/word-pop.sh talk.mp4 --hook 0.2-1.9 --key 5.3-7.4 \
#     --end-card 3 --name "Alex Rivera" [--handle H] [--cta C]
#     Does the same cuts again, lays the recipe and exports talk-word-pop.mp4.
#
# TARGET=reels, shorts or youtube sets the timeline up for that platform instead.
# Needs FFmpeg that can draw text and whisper.cpp with MAKEMYCLIP_WHISPER_MODEL
# set; Montserrat draws the captions when it's installed (`clip fonts`).
set -euo pipefail
# shellcheck source-path=SCRIPTDIR source=common.sh
source "$(dirname "$0")/common.sh"

check_recording 'word-pop.sh <video> [--hook F-T --key F-T --end-card SEC --name N …]' "$@"
video=$1
shift
prepare_recipe "$video" "$@"

if [[ $# -eq 0 ]]; then
  echo "== Phrases (timeline seconds)" >&2
  list_phrases
  printf 'Now run: %q %q --hook F-T --key F-T --end-card 3 --name "Your Name"\n' "$0" "$video" >&2
  exit 0
fi

echo "== Laying the word-pop recipe" >&2
edit_or_preview recipe word-pop "$@"
output=$(output_for "$video" word-pop)
echo "== Exporting $output" >&2
"${clip[@]}" timeline export "$output" >/dev/null
echo "$output"
