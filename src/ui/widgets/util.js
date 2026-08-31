/**
 * Tiny DOM helpers shared by every HUD widget.
 *
 * The whole point of this file is the dirty-checking: `setText` and `setFlag`
 * refuse to touch the DOM unless the value actually changed, which is what
 * makes an event-driven HUD cost nothing on the frames where nothing happened.
 */

/** Create an element, optionally class it, fill it and parent it. */
export function el(tag, cls, parent, html) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (html !== undefined && html !== null) n.innerHTML = html;
  if (parent) parent.appendChild(n);
  return n;
}

/** textContent, but only when it changed. */
export function setText(node, v) {
  if (!node) return false;
  const s = v === null || v === undefined ? '' : String(v);
  if (node.__t === s) return false;
  node.__t = s;
  node.textContent = s;
  return true;
}

/** innerHTML, but only when it changed. */
export function setHTML(node, v) {
  if (!node) return false;
  const s = v === null || v === undefined ? '' : String(v);
  if (node.__h === s) return false;
  node.__h = s;
  node.innerHTML = s;
  return true;
}

/** classList.toggle with a memo, so we never write the same state twice. */
export function setFlag(node, cls, on) {
  if (!node) return false;
  const key = '__c_' + cls;
  const want = !!on;
  if (node[key] === want) return false;
  node[key] = want;
  node.classList.toggle(cls, want);
  return true;
}

/** transform, but only when the string changed. Whole pixels in, always. */
export function setXform(node, v) {
  if (!node) return false;
  if (node.__x === v) return false;
  node.__x = v;
  node.style.transform = v;
  return true;
}

/**
 * opacity, quantised to 1/100 so tiny deltas do not cause style writes.
 *
 * NOTE: the value is ALWAYS written, even at 1. Clearing the inline style to
 * "let the stylesheet win" is wrong here — every pooled widget declares
 * `opacity:0` in CSS as its resting state, so clearing the inline value at full
 * strength makes the element vanish exactly when it matters most.
 */
export function setAlpha(node, a) {
  if (!node) return false;
  const q = a <= 0 ? 0 : a >= 1 ? 1 : Math.round(a * 100) / 100;
  if (node.__a === q) return false;
  node.__a = q;
  node.style.opacity = String(q);
  return true;
}

/** Integer pixels — the difference between a crisp 1px stroke and a grey smear. */
export const ipx = (v) => Math.round(v) || 0;

export const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

/** 3 -> "03". Used for hostile designators and clocks. */
export function pad2(n) {
  const v = Math.max(0, Math.round(n));
  return v < 10 ? '0' + v : String(v);
}

/** Seconds -> M:SS. */
export function mmss(t) {
  const s = Math.max(0, Math.floor(t));
  return Math.floor(s / 60) + ':' + pad2(s % 60);
}

/** Escape user/AI-facing strings before they ever reach innerHTML. */
export function esc(s) {
  return String(s === undefined || s === null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
