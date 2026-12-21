// What the person points at when they say "click this". The control is read where the pointer is
// the moment they start to speak: its words take a second to come, and by then it has moved.
const POINTS = /\b(?:this|that|here)\b/i;

// The smallest control under a point, all of them in 0-1000 of the same display.
function under(marks, at) {
  const [x, y] = at;
  let best = null;
  for (const m of marks || [])
    if (
      !m.password &&
      m.name &&
      x >= m.x &&
      x <= m.x + m.w &&
      y >= m.y &&
      y <= m.y + m.h &&
      (!best || m.w * m.h < best.w * best.h)
    )
      best = m;
  return best;
}

// `at` in pixels of the desktop, `display` the one the marks are on. Null when it is not there.
async function pointed(at, display, marks) {
  const x = Math.round(((at.x - display.x) * 1000) / display.width);
  const y = Math.round(((at.y - display.y) * 1000) / display.height);
  if (!(x >= 0 && x <= 1000 && y >= 0 && y <= 1000)) return null;
  const on = under(await marks().catch(() => []), [x, y]);
  return { at: [x, y], ...(on ? { type: on.type, name: on.name } : {}) };
}
module.exports = { POINTS, pointed, under };
