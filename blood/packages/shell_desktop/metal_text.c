#include <CoreGraphics/CoreGraphics.h>

// UPSTREAM(blood/metal-text): Allow system smoothing on the grayscale atlas without changing glyph advances.
// Only the Metal translation unit calls this function. The OS still decides
// whether to smooth, and the color glyph path retains its own settings.
void pc_metal_font_smoothing(CGContextRef context, bool enabled) {
    (void)enabled;
    CGContextSetAllowsFontSmoothing(context, true);
}
