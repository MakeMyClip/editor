# A private folder for each render's side files

Two exports of the same timeline at once share their intermediate file names (`tl-seg-…`, `tl-text-…`, `tl-word-…`), so one can overwrite a side file the other is still reading. Writing each render's side files to a fresh folder of its own inside the workspace would close that.
