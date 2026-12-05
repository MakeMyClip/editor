# Run the workspace link tests on Windows

`resolveInWorkspace` in `src/workspace.ts` has Windows-only branches that no test has run, because CI runs on Ubuntu only:
- an extended UNC root (`\\?\UNC\server\share\`)
- a drive-less `\folder` link target, which keeps the volume being walked
- refusing a `..` after a name in a link target, because Windows may collapse `sub\..` before it follows `sub`

The Windows-only test in `tests/workspace.test.ts` has never run either. Add a Windows CI job (symlinks need Developer Mode or admin), and check how NTFS resolves `sub\..` in a link target. If it is lexical, the refusal can become a lexical collapse instead.
