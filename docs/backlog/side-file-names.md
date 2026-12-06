# Safe names and a private folder for text side files

Export writes each text clip's line to `tl-text-<segment>-<clip id>.txt` in the workspace, with the clip id as it is, so an id with `/` or `..` names a file in another folder, and a long one can pass the 255-byte limit on a file name. Word files already use a short hash of the picture and text clip ids; give line files the same key.

`runPlan` writes every side file (line and word text, spilled filter graphs) with `writeFile`, which follows a link already at that name, and two exports of the same timeline at once share those names. Writing each render's side files to a fresh folder of its own inside the workspace would close both.
