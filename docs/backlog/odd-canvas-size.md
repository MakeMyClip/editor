# Odd canvas sizes

`clip timeline new --width 360 --height 641` is accepted, though `reframe` refuses odd sizes. Every fit then exports a pixel short (360x640), because `pad` and blurred fill round to even for 4:2:0, while `timeline show` still reports 641. Refuse odd sizes at `new` as `reframe` does, or round them there.
