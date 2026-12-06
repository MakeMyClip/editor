# Unknown CLI options

`clip timeline` commands other than `recipe` and `target` accept options they don't know and extra positional arguments, and drop them. A mistyped `--dry-run` (say `--dry-rnu`) applies the edit, and a mistyped `--font-family` silently uses the default font. `clip timeline recipe` and `clip timeline target` refuse unknown options and extra arguments; give the other commands the same check, from one list of options per command.

`clip timeline recipe` also refuses a one-word value that looks like an option (`--name -M-`), since it can't tell it from a mistyped option. MCP `apply_recipe` takes it. If a real name needs it, add a literal form such as `--name=-M-` to the shared parser.
