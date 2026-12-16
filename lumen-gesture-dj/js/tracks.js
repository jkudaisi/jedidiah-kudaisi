// The four built-in records. Each is synthesised as short stems, then arranged
// into a full track with an intro, a breakdown and an outro to mix over.

export const RECORDS = [
  { name: "Neon Warehouse", key: "8A", bpm: 122, bars: 8, swing: 0, style: "house" },
  { name: "Chrome Pulse", key: "9A", bpm: 128, bars: 8, swing: 0, style: "techno" },
  { name: "Velvet Room", key: "4A", bpm: 104, bars: 4, swing: 0.018, style: "velvet" },
  { name: "Midnight Alley", key: "7A", bpm: 96, bars: 4, swing: 0.012, style: "halftime" },
];

const STEMS = ["drums", "hats", "bass", "synth"];
// One entry per 8 bars: which stems play.
const ARRANGEMENT = [
  ["drums", "hats"],
  ["drums", "hats", "bass"],
  STEMS,
  STEMS,
  ["hats", "synth"],
  STEMS,
  STEMS,
  ["drums", "hats"],
];
const TAIL = 0.6;

const hz = (note) => 440 * 2 ** ((note - 69) / 12);

export function makeNoise(ctx, seconds = 1.2) {
  const length = Math.floor(ctx.sampleRate * seconds);
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  let seed = 1831565813;
  for (let i = 0; i < length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    data[i] = (seed / 4294967295) * 2 - 1;
  }
  return buffer;
}

function envelope(ctx, at, peak, attack, decay) {
  const gain = ctx.createGain();
  const top = at + Math.max(0.002, attack);
  gain.gain.setValueAtTime(1e-4, at);
  gain.gain.exponentialRampToValueAtTime(Math.max(2e-4, peak), top);
  gain.gain.exponentialRampToValueAtTime(1e-4, top + Math.max(0.02, decay));
  return gain;
}

function tone(out, type, at, length, frequencies, level) {
  const osc = out.ctx.createOscillator();
  osc.type = type;
  frequencies.forEach(([freq, after], i) => {
    if (i === 0) osc.frequency.setValueAtTime(freq, at);
    else osc.frequency.exponentialRampToValueAtTime(freq, at + after);
  });
  osc.connect(level);
  osc.start(at);
  osc.stop(at + length);
}

function kick(out, at, level) {
  const body = envelope(out.ctx, at, level, 0.004, 0.26);
  body.connect(out.dest);
  tone(out, "sine", at, 0.32, [[168], [72, 0.05], [46, 0.18]], body);
  const knock = envelope(out.ctx, at, level * 0.42, 0.003, 0.06);
  knock.connect(out.dest);
  tone(out, "sine", at, 0.09, [[230], [108, 0.07]], knock);
  const click = envelope(out.ctx, at, level * 0.2, 0.002, 0.016);
  click.connect(out.dest);
  tone(out, "triangle", at, 0.03, [[1450], [240, 0.018]], click);
}

function noiseHit(out, at, level, decay, type, frequency) {
  const { ctx } = out;
  const source = ctx.createBufferSource();
  source.buffer = out.noise;
  source.loop = true;
  const filter = ctx.createBiquadFilter();
  filter.type = type;
  filter.frequency.value = frequency;
  filter.Q.value = 0.8;
  const gain = envelope(ctx, at, level, 0.003, decay);
  source.connect(filter).connect(gain).connect(out.dest);
  source.start(at);
  source.stop(at + decay + 0.04);
}

function clap(out, at, level) {
  noiseHit(out, at, level, 0.045, "bandpass", 1600);
  noiseHit(out, at + 0.012, level * 0.8, 0.05, "bandpass", 1400);
  noiseHit(out, at + 0.028, level * 0.45, 0.14, "bandpass", 1100);
}

const hat = (out, at, open, level) =>
  noiseHit(out, at, level, open ? 0.16 : 0.035, "highpass", open ? 6200 : 7800);

function bass(out, at, note, length, level) {
  const { ctx } = out;
  const freq = hz(note);
  const amp = envelope(ctx, at, level, 0.012, Math.max(0.06, length));
  amp.connect(out.dest);
  const filter = ctx.createBiquadFilter();
  filter.type = "lowpass";
  filter.Q.value = 7;
  filter.frequency.setValueAtTime(Math.max(120, freq * 1.6), at);
  filter.frequency.exponentialRampToValueAtTime(Math.max(180, freq * 5), at + 0.04);
  filter.frequency.exponentialRampToValueAtTime(
    Math.max(140, freq * 2),
    at + Math.max(0.08, length * 0.7),
  );
  filter.connect(amp);
  const layer = (type, f, level_, to) => {
    const gain = ctx.createGain();
    gain.gain.value = level_;
    gain.connect(to);
    tone(out, type, at, length + 0.05, [[f]], gain);
  };
  layer("sawtooth", freq, 0.35, filter);
  layer("sine", freq, freq < 100 ? 0.85 : 0.55, amp);
  if (freq < 100) layer("sine", freq * 2, 0.35, amp);
}

function chord(out, at, notes, length, level, type, pan) {
  const { ctx } = out;
  const soft = type === "triangle";
  const amp = envelope(ctx, at, level, soft ? 0.08 : 0.015, length);
  const filter = ctx.createBiquadFilter();
  filter.type = "lowpass";
  filter.Q.value = soft ? 0.6 : 4.5;
  const low = soft ? 900 : 320;
  filter.frequency.setValueAtTime(low, at);
  filter.frequency.exponentialRampToValueAtTime(soft ? 1800 : 2800, at + 0.06);
  filter.frequency.exponentialRampToValueAtTime(
    Math.max(200, low * 0.7),
    at + Math.max(0.12, length),
  );
  const panner = ctx.createStereoPanner();
  panner.pan.value = pan;
  filter.connect(amp).connect(panner).connect(out.dest);
  const mix = ctx.createGain();
  mix.gain.value = 1 / notes.length;
  mix.connect(filter);
  for (const note of notes) tone(out, type, at, length + 0.06, [[hz(note)]], mix);
}

function pluck(out, at, note, length, level) {
  const { ctx } = out;
  const freq = hz(note);
  const filter = ctx.createBiquadFilter();
  filter.type = "lowpass";
  filter.Q.value = 3;
  filter.frequency.setValueAtTime(Math.min(6000, freq * 6), at);
  filter.frequency.exponentialRampToValueAtTime(Math.max(400, freq * 1.4), at + length);
  filter.connect(envelope(ctx, at, level, 0.006, length)).connect(out.dest);
  tone(out, "triangle", at, length + 0.04, [[freq], [freq * 0.985, length]], filter);
}

function kickSteps(style) {
  if (style === "halftime") return [0];
  if (style === "velvet") return [0, 8];
  return [0, 4, 8, 12];
}

function playDrums(out, rec, at) {
  const level = { house: 0.92, techno: 0.92, halftime: 1, velvet: 0.72 }[rec.style];
  const claps = { house: 0.4, techno: 0.34, halftime: 0.42, velvet: 0.22 }[rec.style];
  for (let bar = 0; bar < rec.bars; bar++) {
    for (const step of kickSteps(rec.style)) {
      kick(out, at(bar, step), bar % 4 === 0 && step === 0 ? level * 1.1 : level);
    }
    for (const step of rec.style === "halftime" ? [8] : [4, 12]) {
      clap(out, at(bar, step), claps);
    }
  }
}

function playHats(out, rec, at) {
  for (let bar = 0; bar < rec.bars; bar++) {
    for (let step = 0; step < 16; step++) {
      const odd = step % 2 === 1;
      const t = at(bar, step) + (odd ? rec.swing : 0);
      if (rec.style === "house") {
        if (odd && step !== 11) hat(out, t, false, 0.11);
        if (step === 10) hat(out, t, true, 0.16);
      } else if (rec.style === "techno") {
        if (odd) hat(out, t, step === 11, 0.09);
        else hat(out, t, false, step % 4 === 0 ? 0.07 : 0.12);
      } else if (rec.style === "halftime") {
        if (step === 4 || step === 12) hat(out, t, true, 0.1);
        if (step % 4 === 2) noiseHit(out, t, 0.05, 0.05, "highpass", 4000);
      } else if (odd) {
        hat(out, t, false, 0.07);
      }
    }
  }
}

function playBass(out, rec, at, step) {
  if (rec.style === "house") {
    const roots = [45, 45, 41, 41, 40, 40, 43, 43];
    const turns = [48, 40, 45, 43, 43, 48, 47, 40];
    roots.forEach((root, bar) => {
      bass(out, at(bar, 0), root, step * 3.2, 0.42);
      bass(out, at(bar, 4), root, step * 2.6, 0.34);
      bass(out, at(bar, 8), turns[bar], step * 3, 0.38);
      bass(out, at(bar, 12), root, step * 2.4, 0.3);
    });
  } else if (rec.style === "techno") {
    const line = [40, 40, 47, 40, 43, 40, 36, 40];
    for (let bar = 0; bar < rec.bars; bar++) {
      for (let s = 0; s < 16; s += 2) {
        const note = line[(bar + s / 2) % line.length];
        bass(out, at(bar, s), note, step * 1.5, s % 4 === 0 ? 0.36 : 0.26);
      }
    }
  } else if (rec.style === "halftime") {
    [38, 41, 36, 38].forEach((root, bar) => {
      bass(out, at(bar, 0), root, step * 12, 0.48);
      bass(out, at(bar, 10), root + 7, step * 4, 0.22);
    });
  } else {
    [41, 44, 36, 41].forEach((root, bar) => {
      bass(out, at(bar, 0), root, step * 6, 0.34);
      bass(out, at(bar, 8), root + (bar === 2 ? 7 : 0), step * 5, 0.28);
    });
  }
}

function playSynth(out, rec, at, step) {
  if (rec.style === "house") {
    const lead = [64, 67, 69, 67];
    for (let bar = 0; bar < rec.bars; bar++) {
      if (bar % 2 === 1) {
        const notes = bar % 4 === 3 ? [55, 59, 62] : [57, 60, 64];
        chord(out, at(bar, 14), notes, step * 1.6, 0.16, "sawtooth", bar % 4 === 1 ? -0.25 : 0.25);
      }
      if (bar >= 4) {
        pluck(out, at(bar, 0), lead[bar % 4], step * 1.4, 0.1);
        pluck(out, at(bar, 6), lead[(bar + 1) % 4], step * 1.1, 0.08);
        pluck(out, at(bar, 10), 72, step * 0.8, 0.07);
      }
    }
  } else if (rec.style === "techno") {
    for (let bar = 0; bar < rec.bars; bar++) {
      if (bar % 2 === 0) {
        chord(out, at(bar, 6), [52, 55, 59], step * 1.3, 0.1, "sawtooth", -0.2);
        chord(out, at(bar, 14), [52, 55, 59], step * 1.1, 0.08, "sawtooth", 0.2);
      } else {
        pluck(out, at(bar, 2), 76, step, 0.07);
        pluck(out, at(bar, 10), 74, step, 0.06);
      }
    }
  } else if (rec.style === "halftime") {
    [[50, 53, 57], [53, 57, 60], [48, 53, 57], [50, 53, 57]].forEach((notes, bar) => {
      chord(out, at(bar, 0), notes, step * 14, 0.14, "triangle", bar % 2 ? 0.35 : -0.35);
      pluck(out, at(bar, 8), notes[2] + 12, step * 2, 0.08);
    });
  } else {
    [[53, 56, 60], [56, 60, 63], [53, 58, 63], [53, 56, 60]].forEach((notes, bar) => {
      chord(out, at(bar, 0), notes, step * 7, 0.16, "triangle", -0.2);
      chord(out, at(bar, 8), notes, step * 6, 0.13, "triangle", 0.22);
      pluck(out, at(bar, 4), notes[1] + 12, step * 1.5, 0.07);
      pluck(out, at(bar, 12), notes[2] + 12, step * 1.8, 0.06);
    });
  }
}

/** Duck the bass and synth under every kick. */
function sidechain(param, rec, at) {
  param.setValueAtTime(1, 0);
  for (let bar = 0; bar < rec.bars; bar++) {
    for (const s of kickSteps(rec.style)) {
      const t = at(bar, s);
      param.setValueAtTime(1, t);
      param.linearRampToValueAtTime(0.28, t + 0.018);
      param.linearRampToValueAtTime(1, t + 0.218);
    }
  }
}

async function renderStem(rec, stem, sampleRate) {
  const step = 60 / rec.bpm / 4;
  const length = Math.round(step * 16 * rec.bars * sampleRate);
  const ctx = new OfflineAudioContext(2, length + Math.ceil(TAIL * sampleRate), sampleRate);
  const at = (bar, s) => (bar * 16 + s) * step;
  const dest = ctx.createGain();
  dest.connect(ctx.destination);
  const out = { ctx, dest, noise: makeNoise(ctx) };
  if (stem === "drums") playDrums(out, rec, at);
  else if (stem === "hats") playHats(out, rec, at);
  else {
    sidechain(dest.gain, rec, at);
    (stem === "bass" ? playBass : playSynth)(out, rec, at, step);
  }
  const buffer = await ctx.startRendering();
  // Fold the ringing tail back onto the start so the stem loops cleanly.
  return [0, 1].map((ch) => {
    const data = buffer.getChannelData(ch);
    const loop = data.slice(0, length);
    for (let i = length; i < data.length; i++) loop[i - length] += data[i];
    return loop;
  });
}

const stemCache = new Map();

export function renderStems(rec, sampleRate) {
  let stems = stemCache.get(rec);
  if (!stems) {
    stems = Promise.all(STEMS.map((s) => renderStem(rec, s, sampleRate)));
    stemCache.set(rec, stems);
    // Never keep a failure, or the record could never load again.
    stems.catch(() => stemCache.delete(rec));
  }
  return stems;
}

/** The finished record plus its drums and bass, in the same shape as split songs. */
export async function buildRecord(rec, sampleRate) {
  const rendered = await renderStems(rec, sampleRate);
  const loopLength = rendered[0][0].length;
  const section = (loopLength * 8) / rec.bars;

  let energy = 0;
  let peak = 0;
  for (let i = 0; i < loopLength; i++) {
    let sum = 0;
    for (const stem of rendered) sum += stem[0][i];
    energy += sum * sum;
    peak = Math.max(peak, Math.abs(sum));
  }
  const gain = Math.min(0.17 / Math.sqrt(energy / loopLength), 0.95 / peak);

  /** Lay the named stems out over the whole arrangement. */
  const arrange = (names, ch, data, scale) => {
    ARRANGEMENT.forEach((playing, n) => {
      const start = n * section;
      for (const name of names) {
        if (!playing.includes(name)) continue;
        const stem = rendered[STEMS.indexOf(name)][ch];
        for (let i = 0; i < section; i++) data[start + i] += stem[i % loopLength] * scale;
      }
    });
    return data;
  };
  const length = section * ARRANGEMENT.length;
  const whole = (ch) => arrange(STEMS, ch, new Float32Array(length), gain);
  const part = (...names) =>
    [0, 1].map((ch) => {
      const data = arrange(names, ch, new Float32Array(length), gain * 32767);
      return Int16Array.from(data, (v) => Math.max(-32767, Math.min(32767, v)));
    });
  return {
    left: whole(0),
    right: whole(1),
    stems: { drums: part("drums", "hats"), bass: part("bass") },
  };
}
