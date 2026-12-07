# Frame preview past a clip's last video frame

On a source whose audio outlasts its video, `clip timeline frame <sec>` between the last video frame and the clip's end writes no image on FFmpeg 7.1 ("Nothing was written into output file"), whatever the fit; FFmpeg 6.0 shows the last frame. Clamp the preview to the last video frame, or hold the last frame there.
