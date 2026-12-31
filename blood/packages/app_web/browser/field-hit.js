// Canvas controls receive pointer gestures through the surface. The DOM
// editor must reserve the same insets for overlaid actions, otherwise the
// input takes the down event and cancels the button's activation.
// UPSTREAM(blood/web-hit-clip): fieldHitClip excludes overlapping actionable children from the DOM field.
export function fieldHitClip(field, controls, buttonRole, scale) {
  if (!field.pad) return "";
  if (field.resizableArea) {
    // Let the canvas own exactly the same resize corner as Desktop.
    // The rest of the text area remains a real DOM editor for selection and IME.
    const edge = (field.pad[0] + field.pad[2]) * scale;
    const inset = "calc(100% - " + edge + "px)";
    return (
      "polygon(0 0,100% 0,100% " + inset + "," + inset + " " + inset + "," + inset + " 100%,0 100%)"
    );
  }
  const [, right, , left] = field.pad;
  if (right < 12 && left < 12) return "";
  const [x, y, w, h] = field.rect;
  let start = 0,
    end = 0;
  for (const other of controls) {
    if (other.role !== buttonRole || other.overlay !== field.overlay) continue;
    const [ox, oy, ow, oh] = other.rect;
    if (ow <= 0 || oh <= 0 || ox >= x + w || ox + ow <= x || oy >= y + h || oy + oh <= y) continue;
    // A wide background target or a neighboring row cannot own the
    // inset. Allow half a point for independent rounding on Retina.
    const center = oy + oh / 2;
    if (oh > h + 8 || center < y || center > y + h) continue;
    if (ox >= x + w - right - 0.5 && ox + ow <= x + w + 0.5) end = Math.max(end, x + w - ox);
    else if (ox >= x - 0.5 && ox + ow <= x + left + 0.5) start = Math.max(start, ox + ow - x);
  }
  if ((!start && !end) || start + end >= w) return "";
  return "inset(0 " + end * scale + "px 0 " + start * scale + "px)";
}
