// Every control is grabbed, moved and released the same way, whether the
// pointer is a mouse, a touch, or a pinched hand in front of the camera.

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const MAGNET = 26; // px a pinch may miss a control by

const controls = new Set();

export function register(el, { grab, move, release, overButtons = false }) {
  const control = {
    el,
    holder: null,
    grab(holder, point) {
      if (control.holder != null || el.disabled) return false;
      control.holder = holder;
      el.classList.add("held");
      grab?.(point);
      return true;
    },
    move(holder, point) {
      if (control.holder === holder) move?.(point);
    },
    release(holder) {
      if (control.holder !== holder) return;
      control.holder = null;
      el.classList.remove("held");
      release?.();
    },
  };
  controls.add(control);

  const at = (e) => ({ x: e.clientX, y: e.clientY });
  el.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    // Things layered on a control, like the camera's own buttons, stay usable.
    if (!overButtons && !el.matches("button") && e.target.closest("button, select")) return;
    if (!control.grab(e.pointerId, at(e))) return;
    el.setPointerCapture(e.pointerId);
  });
  el.addEventListener("pointermove", (e) => control.move(e.pointerId, at(e)));
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
    el.addEventListener(type, (e) => control.release(e.pointerId));
  }
  return control;
}

/** The control under a point, or the nearest one just off it. */
export function controlAt({ x, y }) {
  let best = null;
  for (const control of controls) {
    const r = control.el.getBoundingClientRect();
    if (!r.width || control.el.disabled) continue;
    const gap = Math.hypot(
      Math.max(r.left - x, 0, x - r.right),
      Math.max(r.top - y, 0, y - r.bottom),
    );
    if (gap > MAGNET) continue;
    // Inside beats near; among those inside, the smallest is on top.
    const score = gap > 0 ? 1e7 + gap : r.width * r.height;
    if (!best || score < best.score) best = { control, score };
  }
  return best?.control ?? null;
}

export function button(el, onPress) {
  // Screen readers and the keyboard send a click with no pointer press (detail 0).
  el.addEventListener("click", (e) => e.detail === 0 && onPress());
  return register(el, { grab: onPress });
}

function slider(el, { label, min, max, value, step, format, onChange }) {
  el.tabIndex = 0;
  el.setAttribute("role", "slider");
  el.setAttribute("aria-label", label);
  el.setAttribute("aria-valuemin", min);
  el.setAttribute("aria-valuemax", max);
  const api = {
    value,
    set(next, notify = true) {
      api.value = clamp(next, min, max);
      el.style.setProperty("--at", (api.value - min) / (max - min));
      el.setAttribute("aria-valuenow", api.value.toFixed(3));
      el.setAttribute("aria-valuetext", format(api.value));
      if (notify) onChange(api.value);
    },
  };
  el.addEventListener("keydown", (e) => {
    const dir = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1 }[e.key];
    if (!dir) return;
    e.preventDefault();
    e.stopPropagation();
    api.set(api.value + dir * step);
  });
  el.addEventListener("dblclick", () => api.set(value));
  api.set(value);
  return api;
}

const percent = (v) => `${Math.round(v * 100)}%`;

export function knob(host, { label, min = -1, max = 1, value = 0, onChange }) {
  host.classList.add("knob-wrap");
  host.innerHTML = `<div class="knob"><i></i></div><span>${label.short}</span>`;
  const el = host.firstElementChild;
  const api = slider(el, {
    label: label.full, min, max, value, step: (max - min) / 20, format: percent, onChange,
  });
  let from;
  register(el, {
    grab: (p) => (from = { y: p.y, value: api.value }),
    move: (p) => {
      let next = from.value + ((from.y - p.y) / 150) * (max - min);
      if (min < 0 && Math.abs(next) < 0.07) next = 0; // a notch at the middle
      api.set(next);
    },
  });
  return api;
}

export function fader(host, options) {
  const { horizontal = false, invert = false, min = 0, max = 1 } = options;
  host.classList.add("fader", horizontal ? "across" : "upright");
  host.innerHTML = `<i class="slot"></i><i class="cap"></i>`;
  const api = slider(host, { format: percent, step: (max - min) / 20, ...options, min, max });
  let from;
  register(host, {
    grab: (p) => (from = { ...p, value: api.value }),
    move: (p) => {
      const cap = parseFloat(getComputedStyle(host).getPropertyValue("--cap"));
      const travel = (horizontal ? host.clientWidth : host.clientHeight) - cap;
      const moved = horizontal ? p.x - from.x : (from.y - p.y) * (invert ? -1 : 1);
      api.set(from.value + (moved / travel) * (max - min));
    },
  });
  return api;
}
