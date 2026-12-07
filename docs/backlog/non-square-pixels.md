# Non-square pixels

Every fit sizes the picture from its coded size and then sets square pixels, so a source with non-square pixels is squeezed: 1440x1080 at a 4:3 sample aspect ratio (16:9 on screen) shows 1440 wide on a 1920x1080 canvas, with bars under contain and blurred sides under blur. Fit from the display aspect ratio instead (scale to `iw*sar` first, or read the SAR in the probe), in the framing filters and the frame preview alike.
