# Unknown CLI options

Most `clip timeline` commands accept options they don't know and extra positional arguments, and drop them. A mistyped `--dry-run` (say `--dry-rnu`) applies the edit, and a mistyped `--font-family` silently uses the default font. `clip timeline recipe`, `clip timeline target` and `clip timeline targets` refuse unknown options and extra arguments. Give the other commands the same check, from one list of options per command.

`clip timeline recipe` also refuses a one-word value that looks like an option (`--name -M-`), since it can't tell it from a mistyped option. MCP `apply_recipe` takes it. If a real name needs it, add a literal form such as `--name=-M-` to the shared parser.

An option given no value takes the next argument as its value, so it can swallow `--dry-run`: `clip timeline split-edit <clipId> none --transcript --dry-run` clears the split edit instead of previewing it, and `--font-family --dry-run` does the same on captions. Refuse a value that is itself one of the command's options, as `recipe` does.
