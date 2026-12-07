#!/usr/bin/env bash
# The explainer starter recipe on your own recording: a pull-back on the reveal,
# clean-box captions, a name tag and an end card, exported as a vertical mp4.
#
#   docs/examples/explainer.sh talk.mp4
#     Cuts the pauses, sets the timeline up for TikTok and transcribes it, then
#     lists each phrase with its times. Pick the reveal and where the
#     name tag shows from that list.
#
#   docs/examples/explainer.sh talk.mp4 --reveal 2.0-5.2 --tag 0.2-1.9 \
#     --end-card 3 --name "Alex Rivera" [--role R] [--handle H] [--cta C]
#     Does the same cuts again, lays the recipe and exports talk-explainer.mp4.
#
# TARGET=reels, shorts or youtube sets the timeline up for that platform instead.
# Needs FFmpeg that can draw text and whisper.cpp with MAKEMYCLIP_WHISPER_MODEL
# set; Montserrat draws the captions when it's installed (`clip fonts`).
set -euo pipefail
# shellcheck source-path=SCRIPTDIR source=common.sh
source "$(dirname "$0")/common.sh"

video=${1:?usage: explainer.sh <video> [--reveal F-T --tag F-T --end-card SEC --name N …]}
shift
prepare "$video" "${TARGET:-tiktok}"

if [[ $# -eq 0 ]]; then
  echo "== Phrases (timeline seconds)" >&2
  list_phrases
  echo "Now run: $0 $video --reveal F-T --tag F-T --end-card 3 --name \"Your Name\"" >&2
  exit 0
fi

echo "== Laying the explainer recipe" >&2
"${clip[@]}" timeline recipe explainer "$@" | json_field warnings >&2
output=$(output_for "$video" explainer)
echo "== Exporting $output" >&2
"${clip[@]}" timeline export "$output" >/dev/null
echo "$output"
