# Resolution change mid-clip

When a source changes resolution partway through, FFmpeg rebuilds the filter graph at the switch and drops the frames queued in it. Every fit loses a frame or so there; blurred fill loses one more, since its `overlay` holds a frame. Normalize the size before the graph, or try keeping the graph across the change (`-reinit_filter 0`), and cover the switch in an integration test.
