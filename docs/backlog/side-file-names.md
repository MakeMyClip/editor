# Safe names for text side files

Export writes each text clip's line to `tl-text-<segment>-<clip id>.txt` in the workspace, with the clip id as it is. A clip id with `/` or `..` in it names a file in another folder. Word files already write the id with every byte but a letter, digit, `-` or `_` as `%XX`; give line files the same token, or write a render's side files to a folder of its own.
