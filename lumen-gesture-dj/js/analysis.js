// Everything worked out about a song: its waveform, tempo, first downbeat, key
// and loudness. Runs in analysis-worker.js, so adding music never stalls the decks.

export const BINS_PER_SECOND = 200;
const TARGET_LOUDNESS = 0.17;

/** Peak level and low-end level, 200 times a second. */
export function scan(left, right, sampleRate) {
  const hop = sampleRate / BINS_PER_SECOND;
  const bins = Math.ceil(left.length / hop);
  const peak = new Float32Array(bins);
  const low = new Float32Array(bins);
  const k = 1 - Math.exp((-2 * Math.PI * 160) / sampleRate);
  let lp = 0;
  let lp2 = 0;
  for (let b = 0; b < bins; b++) {
    const end = Math.min(left.length, Math.round((b + 1) * hop));
    let hi = 0;
    let lo = 0;
    for (let i = Math.round(b * hop); i < end; i++) {
      const v = (left[i] + right[i]) * 0.5;
      lp += (v - lp) * k;
      lp2 += (lp - lp2) * k;
      hi = Math.max(hi, Math.abs(v));
      lo = Math.max(lo, Math.abs(lp2));
    }
    peak[b] = hi;
    low[b] = lo;
  }
  return { peak, low };
}

/** Returns { bpm, offset } or null when there is no steady beat to find. */
export function detectTempo({ peak, low }) {
  const window = Math.min(peak.length, 100 * BINS_PER_SECOND);
  const start = Math.floor((peak.length - window) / 2);
  const onset = new Float32Array(window);
  let mean = 0;
  for (let i = 1; i < window; i++) {
    const a = start + i;
    onset[i] =
      Math.max(0, low[a] - low[a - 1]) * 2 + Math.max(0, peak[a] - peak[a - 1]) * 0.5;
    mean += onset[i];
  }
  mean /= window;
  if (window < 4 * BINS_PER_SECOND || mean < 1e-5) return null;
  for (let i = 0; i < window; i++) onset[i] -= mean;

  const at = (x) => {
    const i = Math.floor(x);
    const f = x - i;
    return (onset[i] ?? 0) * (1 - f) + (onset[i + 1] ?? 0) * f;
  };
  const correlate = (lag) => {
    let sum = 0;
    const n = window - Math.ceil(lag) - 1;
    for (let i = 0; i < n; i++) sum += onset[i] * at(i + lag);
    return sum / Math.max(1, n);
  };

  // Coarse pass. The gentle weighting settles half-time/double-time ties near 120.
  let best = null;
  for (let bpm = 70; bpm <= 180; bpm += 0.5) {
    const beat = (60 / bpm) * BINS_PER_SECOND;
    const weight = Math.exp(-0.5 * (Math.log2(bpm / 120) / 0.7) ** 2);
    const score =
      (correlate(beat) + 0.5 * correlate(beat * 2) + 0.5 * correlate(beat * 4)) * weight;
    if (!best || score > best.score) best = { bpm, score };
  }
  if (best.score <= 0) return null;

  // Fine pass: the grid whose lines collect the most hits over the whole window.
  let fine = { score: -Infinity };
  for (let bpm = best.bpm - 0.8; bpm <= best.bpm + 0.8; bpm += 0.02) {
    const beat = (60 / bpm) * BINS_PER_SECOND;
    const beats = Math.floor(window / beat) - 1;
    for (let phase = 0; phase < beat; phase++) {
      let score = 0;
      for (let n = 0; n < beats; n++) score += at(phase + n * beat);
      score /= beats;
      if (score > fine.score) fine = { score, bpm, phase };
    }
  }
  const whole = Math.round(fine.bpm);
  const bpm = Math.abs(fine.bpm - whole) < 0.05 ? whole : Math.round(fine.bpm * 100) / 100;
  return { bpm, offset: ((start + fine.phase) / BINS_PER_SECOND) % (60 / bpm) };
}

/** Which beat of four is "one"? Songs change most on the first beat of a bar. */
export function findDownbeat({ peak, low }, { bpm, offset }) {
  const beat = (60 / bpm) * BINS_PER_SECOND;
  const first = offset * BINS_PER_SECOND;
  const average = (data, from) => {
    let sum = 0;
    const a = Math.round(from);
    const b = Math.min(data.length, Math.round(from + beat));
    for (let i = a; i < b; i++) sum += data[i];
    return sum / Math.max(1, b - a);
  };
  const change = [0, 0, 0, 0];
  let before = null;
  for (let n = 0; first + (n + 1) * beat < peak.length; n++) {
    const now = [average(low, first + n * beat), average(peak, first + n * beat)];
    if (before) {
      // Things tend to come in on the one, so getting louder says more than quieter.
      const weigh = (d) => (d > 0 ? d * d : d * d * 0.4);
      change[n % 4] += weigh(now[0] - before[0]) * 4 + weigh(now[1] - before[1]);
    }
    before = now;
  }
  return offset + change.indexOf(Math.max(...change)) * (60 / bpm);
}

// ---------- key ----------

const MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

/** The key as a Camelot code such as "8A", which is how DJs compare keys. */
export function detectKey(left, right, sampleRate) {
  // A quarter of the sample rate still holds every note that matters here.
  const rate = sampleRate / 4;
  const size = 8192;
  const data = new Float32Array(Math.floor(left.length / 4));
  for (let i = 0; i < data.length; i++) {
    const j = i * 4;
    data[i] =
      left[j] + left[j + 1] + left[j + 2] + left[j + 3] +
      right[j] + right[j + 1] + right[j + 2] + right[j + 3];
  }
  const shape = Float64Array.from({ length: size }, (_, i) =>
    0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size));
  const chroma = new Float64Array(12);
  const notes = [];
  for (let note = 36; note < 96; note++) {
    const w = (2 * Math.PI * 440 * 2 ** ((note - 69) / 12)) / rate;
    notes.push({ pitch: note % 12, c: 2 * Math.cos(w) });
  }
  const frames = Math.min(120, Math.floor(data.length / size));
  const gap = frames > 1 ? (data.length - size) / (frames - 1) : 0;
  for (let f = 0; f < frames; f++) {
    const start = Math.floor(f * gap);
    const frame = new Float64Array(12);
    for (const { pitch, c } of notes) {
      // Goertzel: the strength of exactly one note.
      let s1 = 0;
      let s2 = 0;
      for (let i = 0; i < size; i++) {
        const s = data[start + i] * shape[i] + c * s1 - s2;
        s2 = s1;
        s1 = s;
      }
      frame[pitch] += Math.sqrt(Math.max(0, s1 * s1 + s2 * s2 - c * s1 * s2));
    }
    const total = frame.reduce((a, b) => a + b, 0);
    if (total > 1e-3) frame.forEach((v, i) => (chroma[i] += v / total));
  }

  const fit = (profile, root) => {
    const mean = (a) => a.reduce((x, y) => x + y, 0) / 12;
    const mc = mean(chroma);
    const mp = mean(profile);
    let dot = 0;
    let cc = 1e-12;
    let pp = 0;
    for (let i = 0; i < 12; i++) {
      const c = chroma[(root + i) % 12] - mc;
      const p = profile[i] - mp;
      dot += c * p;
      cc += c * c;
      pp += p * p;
    }
    return dot / Math.sqrt(cc * pp);
  };
  let best = { score: 0.3, key: "" };
  for (let root = 0; root < 12; root++) {
    for (const [profile, letter] of [[MAJOR, "B"], [MINOR, "A"]]) {
      const score = fit(profile, root);
      if (score > best.score) best = { score, key: camelot(root, letter) };
    }
  }
  return best.key;
}

export function camelot(root, letter) {
  const major = letter === "B" ? root : root + 3;
  return `${((major * 7 + 7) % 12) + 1}${letter}`;
}

// ---------- all together ----------

export function analyse(left, right, sampleRate) {
  const wave = scan(left, right, sampleRate);
  const tempo = detectTempo(wave);
  const offset = tempo ? findDownbeat(wave, tempo) : 0;

  // Loudness of the busy parts, so quiet intros don't make a song too loud.
  const blocks = [];
  const size = Math.floor(sampleRate / 2);
  for (let start = 0; start + size <= left.length; start += size) {
    let sum = 0;
    for (let i = start; i < start + size; i += 4) sum += left[i] ** 2 + right[i] ** 2;
    blocks.push(Math.sqrt((sum * 4) / (2 * size)));
  }
  blocks.sort((a, b) => b - a);
  const busy = blocks[Math.floor(blocks.length * 0.3)] ?? 0;
  const gain = busy > 1e-3 ? Math.min(2.5, Math.max(0.4, TARGET_LOUDNESS / busy)) : 1;

  let last = wave.peak.length - 1;
  const quiet = 0.04 / gain;
  while (last > 0 && wave.peak[last] < quiet) last--;

  return {
    wave,
    facts: {
      bpm: tempo?.bpm ?? 120,
      steady: Boolean(tempo),
      offset,
      key: detectKey(left, right, sampleRate),
      gain,
      end: (last + 1) / BINS_PER_SECOND,
      duration: left.length / sampleRate,
    },
  };
}
