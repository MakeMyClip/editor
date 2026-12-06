# Blurred fill builds a background the picture hides

With fit `blur`, a clip whose picture already covers the canvas (16:9 footage on a 16:9 canvas, unzoomed) still goes through the blurred-fill filters: export scales, blurs and darkens a background, then overlays the picture over all of it. A 1080p render took about 30% more CPU than the same render with `contain`. Have the compiler use the plain path when the fitted picture covers the canvas. `clip timeline target youtube` sets `blur` for every timeline, so this hits ordinary landscape footage.
