import { BINS_PER_SECOND } from "./analysis.js";

const COLOURS = ["#3ad6c5", "#ff6480"];
const LAMP = "#f3b33d";
const INK = "#f4efe4";
/** Radians a record turns per second at 33⅓ rpm. */
export const TURN = (2 * Math.PI * (100 / 3)) / 60;

/** Match a canvas to its box. Returns a cleared context in CSS pixels. */
export function fit(canvas) {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  const w = Math.round(width * dpr);
  const h = Math.round(height * dpr);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const g = canvas.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, width, height);
  return { g, width, height };
}

function disc(g, x, y, radius, fill) {
  g.fillStyle = fill;
  g.beginPath();
  g.arc(x, y, radius, 0, 2 * Math.PI);
  g.fill();
}

const WAVE_SPEED = 120; // px per second of music

/** Scrolling waveform. Deck A stands on the shared line, deck B hangs from it. */
export function drawWave(canvas, deck) {
  const { g, width, height } = fit(canvas);
  const { track } = deck;
  const middle = width / 2;
  if (track) {
    // Drawn in real time, so two synced decks show their beats lined up.
    const perPixel = deck.pitch / WAVE_SPEED;
    const pos = deck.position;
    const toX = (t) => middle + (t - pos) / perPixel;
    const bar = (x, w, h) => g.fillRect(x, deck.index === 0 ? height - h : 0, w, h);

    if (deck.loop) {
      const { start, end } = deck.loop;
      g.fillStyle = "rgba(243,179,61,.22)";
      g.fillRect(toX(start), 0, toX(end) - toX(start), height);
    }
    const loud = track.gain ?? 1;
    const layers = [
      [deck.wave.peak, COLOURS[deck.index]],
      [deck.wave.low, "rgba(255,255,255,.55)"],
    ];
    for (const [data, colour] of layers) {
      g.fillStyle = colour;
      for (let x = 0; x < width; x += 2) {
        const t = pos + (x - middle) * perPixel;
        if (t < 0 || t > deck.duration) continue;
        const from = Math.floor(t * BINS_PER_SECOND);
        const to = Math.max(from + 1, Math.floor((t + 2 * perPixel) * BINS_PER_SECOND));
        let v = 0;
        for (let i = from; i < to; i++) v = Math.max(v, data[i] ?? 0);
        bar(x, 1.5, Math.min(1, v * loud) * height * 0.95);
      }
    }
    const beat = 60 / track.bpm;
    const reach = middle * perPixel;
    const first = Math.ceil((pos - reach - track.offset) / beat);
    const last = Math.floor((pos + reach - track.offset) / beat);
    for (let n = first; n <= last; n++) {
      const t = track.offset + n * beat;
      if (t < 0 || t > deck.duration) continue;
      const strong = n % 4 === 0;
      g.fillStyle = strong ? "rgba(255,255,255,.75)" : "rgba(255,255,255,.3)";
      bar(toX(t), 1, strong ? height : height * 0.35);
    }
    g.fillStyle = LAMP;
    for (const t of deck.hotcues) if (t != null) g.fillRect(toX(t) - 1, 0, 3, height);
  }
  g.fillStyle = INK;
  g.fillRect(middle - 1, 0, 2, height);
}

/** The whole track in one strip. */
export function drawOverview(canvas, deck) {
  const { g, width, height } = fit(canvas);
  const { track } = deck;
  if (!track) return;
  const { peak } = deck.wave;
  const toX = (t) => (t / deck.duration) * width;
  const now = toX(deck.position);
  for (let x = 0; x < width; x += 2) {
    const from = Math.floor((x / width) * peak.length);
    const to = Math.max(from + 1, Math.floor(((x + 2) / width) * peak.length));
    const stride = Math.max(1, Math.floor((to - from) / 24));
    let v = 0;
    for (let i = from; i < to; i += stride) v = Math.max(v, peak[i] ?? 0);
    const h = Math.max(1, Math.min(1, v * (track.gain ?? 1)) * height);
    g.fillStyle = x < now ? "rgba(244,239,228,.3)" : COLOURS[deck.index];
    g.fillRect(x, (height - h) / 2, 1.4, h);
  }
  if (deck.loop) {
    const { start, end } = deck.loop;
    g.fillStyle = "rgba(243,179,61,.4)";
    g.fillRect(toX(start), 0, Math.max(2, toX(end) - toX(start)), height);
  }
  g.fillStyle = LAMP;
  for (const t of deck.hotcues) if (t != null) g.fillRect(toX(t) - 1, 0, 2, height);
  g.fillStyle = INK;
  g.fillRect(now - 1, 0, 2, height);
}

export class Platter {
  constructor(canvas, deck) {
    this.canvas = canvas;
    this.deck = deck;
    this.record = document.createElement("canvas");
    this.key = "";
  }

  draw(held) {
    const { g, width, height } = fit(this.canvas);
    const { deck } = this;
    const size = Math.min(width, height);
    const radius = size / 2 - 2;
    if (radius < 20) return;
    const key = `${size}|${this.canvas.width}|${deck.track?.name}|${document.fonts.status}`;
    if (key !== this.key) {
      this.key = key;
      this.press(size, radius);
    }
    g.translate(width / 2, height / 2);

    // Metal platter with strobe dots, then the record on top.
    disc(g, 0, 0, radius, "#3a3940");
    g.save();
    g.rotate(deck.position * TURN);
    g.fillStyle = "#d8d3c8";
    for (let i = 0; i < 72; i++) {
      g.rotate((2 * Math.PI) / 72);
      g.fillRect(radius * 0.965, -1.2, radius * 0.02, 2.4);
    }
    g.drawImage(this.record, -size / 2, -size / 2, size, size);
    g.restore();

    // The light stays put while the grooves turn under it.
    const shine = g.createConicGradient(0.6, 0, 0);
    for (const start of [0, 0.5]) {
      shine.addColorStop(start, "rgba(255,255,255,0)");
      shine.addColorStop(start + 0.08, "rgba(255,255,255,.14)");
      shine.addColorStop(start + 0.16, "rgba(255,255,255,0)");
    }
    g.fillStyle = shine;
    g.beginPath();
    g.arc(0, 0, radius * 0.93, 0, 2 * Math.PI);
    g.arc(0, 0, radius * 0.36, 0, 2 * Math.PI, true);
    g.fill();

    g.strokeStyle = held ? COLOURS[deck.index] : "#000";
    g.lineWidth = held ? 4 : 2;
    g.beginPath();
    g.arc(0, 0, radius - 1, 0, 2 * Math.PI);
    g.stroke();
    this.tonearm(g, radius);
  }

  /** Paint the record once; after that it only has to turn. */
  press(size, radius) {
    const { deck, record } = this;
    const colour = COLOURS[deck.index];
    const scale = this.canvas.width / this.canvas.clientWidth;
    record.width = record.height = Math.round(size * scale);
    const g = record.getContext("2d");
    g.scale(scale, scale);
    g.translate(size / 2, size / 2);
    disc(g, 0, 0, radius * 0.93, "#0d0c0f");
    g.lineWidth = 0.7;
    for (let r = radius * 0.4, n = 0; r < radius * 0.91; r += 2.2, n++) {
      g.strokeStyle = n % 9 === 0 ? "rgba(255,255,255,.15)" : "rgba(255,255,255,.05)";
      g.beginPath();
      g.arc(0, 0, r, 0, 2 * Math.PI);
      g.stroke();
    }
    disc(g, 0, 0, radius * 0.36, colour);
    disc(g, 0, 0, radius * 0.335, INK);
    g.fillStyle = colour;
    g.beginPath();
    g.arc(0, 0, radius * 0.335, Math.PI, 2 * Math.PI);
    g.fill();
    g.fillStyle = "#17161a";
    g.textAlign = "center";
    g.font = `800 ${radius * 0.15}px Syne, sans-serif`;
    g.fillText("AB"[deck.index], 0, -radius * 0.12);
    g.font = `600 ${radius * 0.08}px "Barlow Condensed", sans-serif`;
    g.fillText(deck.track?.name ?? "", 0, radius * 0.15, radius * 0.56);
    disc(g, 0, 0, radius * 0.02, "#17161a");
    // A sticker, so you can see where the record is when you scratch.
    g.fillStyle = INK;
    g.fillRect(-radius * 0.012, -radius * 0.91, radius * 0.024, radius * 0.2);
  }

  /** The arm tracks inwards as the record plays. */
  tonearm(g, radius) {
    const { deck } = this;
    const side = deck.index === 0 ? 1 : -1;
    const done = deck.duration ? deck.position / deck.duration : 0;
    const pivot = { x: side * radius * 0.93, y: -radius * 0.88 };
    const reach = radius * (0.86 - done * 0.42);
    const tip = { x: side * Math.cos(0.12) * reach, y: Math.sin(0.12) * reach };
    g.lineCap = "round";
    const line = (shift, colour, width) => {
      g.strokeStyle = colour;
      g.lineWidth = radius * width;
      g.beginPath();
      g.moveTo(pivot.x + shift, pivot.y + shift);
      g.lineTo(tip.x + shift, tip.y + shift);
      g.stroke();
    };
    line(4, "rgba(0,0,0,.45)", 0.035);
    line(0, "#cfcac0", 0.028);
    g.save();
    g.translate(tip.x, tip.y);
    g.rotate(Math.atan2(tip.y - pivot.y, tip.x - pivot.x));
    g.fillStyle = "#6a6672";
    g.fillRect(-radius * 0.1, -radius * 0.04, radius * 0.14, radius * 0.08);
    g.restore();
    disc(g, pivot.x, pivot.y, radius * 0.1, "#55535c");
    disc(g, pivot.x, pivot.y, radius * 0.06, "#cfcac0");
  }
}

export function drawMeter(canvas, level) {
  const { g, width, height } = fit(canvas);
  const steps = 14;
  const lit = Math.round((1 + Math.log10(Math.max(level, 1e-4)) / 1.8) * steps);
  const gap = 2;
  const h = (height - gap * (steps - 1)) / steps;
  for (let i = 0; i < steps; i++) {
    g.fillStyle = i >= lit ? "#37353d" : i > 12 ? "#ff4b3e" : i > 9 ? LAMP : "#7fd06b";
    g.fillRect(0, height - (i + 1) * h - i * gap, width, h);
  }
}

const BONES = [
  [0, 1, 2, 3, 4],
  [0, 5, 6, 7, 8],
  [5, 9, 10, 11, 12],
  [9, 13, 14, 15, 16],
  [13, 17, 18, 19, 20],
  [0, 17],
];

export function drawHand(g, points, colour, width) {
  g.strokeStyle = colour;
  g.lineWidth = width;
  g.lineCap = g.lineJoin = "round";
  g.beginPath();
  for (const [start, ...rest] of BONES) {
    g.moveTo(points[start].x, points[start].y);
    for (const i of rest) g.lineTo(points[i].x, points[i].y);
  }
  g.stroke();
}

export function drawCursor(g, { x, y }, pinched) {
  g.beginPath();
  g.arc(x, y, pinched ? 11 : 19, 0, 2 * Math.PI);
  g.lineWidth = 8;
  g.strokeStyle = "rgba(0,0,0,.55)";
  g.stroke();
  g.lineWidth = 4;
  g.strokeStyle = pinched ? LAMP : INK;
  g.stroke();
}

export const handColour = (pinched) => (pinched ? LAMP : INK);
