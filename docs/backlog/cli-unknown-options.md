# Unknown CLI options

`clip timeline` commands other than `recipe` accept options they don't know and extra positional arguments, and drop them. A mistyped `--dry-run` (say `--dry-rnu`) applies the edit, and a mistyped `--font-family` silently uses the default font. `clip timeline recipe` refuses unknown options and extra arguments; give the other commands the same check, from one list of options per command.
