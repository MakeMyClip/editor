# Preset errors over HTTP

`/api/timeline/verbs` answers 500 when `apply_preset` refuses a request (`PresetError`, and `CardError` for author cards), though the caller can fix it. Classify both as client conditions (422) with their messages, as `CompositionOpError` is.
