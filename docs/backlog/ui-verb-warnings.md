# Show verb warnings in the browser editor

`clip ui`'s `handleApplyVerbs` (`src/ui/web/src/App.tsx`) reads only `applied` from `POST /api/timeline/verbs` and drops its `warnings`, so the editor never shows them: a cut edge with no clear pause after "Cut selected words" or "Remove repeated takes", a split edit whose captions didn't move, and the rest. `handleMakeShort` already puts its warnings in the notice; do the same for every verb.
