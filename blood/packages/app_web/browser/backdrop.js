// HeroUI converts a CSS scrim to premultiplied linear paint for the GPU.
// Even a black scrim can have nonzero RGB after that conversion on a tinted
// window. When Canvas 2D paints a separate overlay the browser blends in
// display sRGB. Recover the common dimming ratio over this frame's window.
// UPSTREAM(bloodheroui/canvas-scrim): blackBackdrop recovers display-space opacity from the linear wash.
export function blackBackdrop(half, base, fill, toSrgb) {
  const alpha = half(fill + 6);
  if (!(alpha > 0 && alpha < 1) || half(base + 6) !== 1) return null;
  let brightest = 0,
    opacity = 0;
  for (let offset = 0; offset < 6; offset += 2) {
    const channel = half(base + offset);
    const background = toSrgb(channel);
    if (background > brightest) {
      brightest = background;
      opacity = 1 - toSrgb(half(fill + offset) + channel * (1 - alpha)) / background;
    }
  }
  if (!(opacity > 0 && opacity <= 1)) return null;
  // Reject tinted fills. The tolerance only covers half-float quantization.
  for (let offset = 0; offset < 6; offset += 2) {
    const channel = half(base + offset);
    const dest = toSrgb(half(fill + offset) + channel * (1 - alpha));
    if (!(Math.abs(dest - toSrgb(channel) * (1 - opacity)) <= 1 / 255)) return null;
  }
  return "rgba(0,0,0," + opacity + ")";
}
