import { makeNoise } from "./tracks.js";
import { Library, tempoRatio } from "./library.js";

export const PITCH_RANGE = 0.2;
export const STEMS = ["vocals", "drums", "bass", "other"];
const ALL_ON = { vocals: 1, drums: 1, bass: 1, other: 1 };

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function makeReverb(ctx) {
  const length = Math.floor(ctx.sampleRate * 1.7);
  const buffer = ctx.createBuffer(2, length, ctx.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const data = buffer.getChannelData(ch);
    let smooth = 0;
    for (let i = 0; i < length; i++) {
      smooth += (Math.random() * 2 - 1 - smooth) * 0.18;
      data[i] = smooth * (1 - i / length) ** 2.4;
    }
  }
  return buffer;
}

function biquad(ctx, type, frequency, q = 0.7) {
  const node = ctx.createBiquadFilter();
  node.type = type;
  node.frequency.value = frequency;
  node.Q.value = q;
  return node;
}

class Deck {
  constructor(engine, index) {
    this.engine = engine;
    this.index = index;
    this.track = null; // library entry
    this.wave = null;
    this.duration = 0;
    this.loadToken = 0;
    this.loadingTrack = null;
    this.playing = false;
    this.pitch = 1;
    this.synced = false;
    this.keyLock = true;
    this.cue = 0;
    this.hotcues = [null, null, null, null];
    this.loop = null;
    this.reported = { pos: 0, rate: 0, at: 0 };
    this.hasStems = false;
    this.split = null; // { stage, share } while stems are being made
    this.stems = { ...ALL_ON }; // the person's levels
    this.auto = { ...ALL_ON, low: 0, echo: 0 }; // what a transition adds on top
    this.knobs = { low: 0, filter: 0 };
    this.pad = { filter: 0, echo: 0 };

    const { ctx } = engine;
    this.trim = ctx.createGain();
    this.low = biquad(ctx, "lowshelf", 220);
    this.mid = biquad(ctx, "peaking", 1000, 0.8);
    this.high = biquad(ctx, "highshelf", 3200);
    this.lowpass = biquad(ctx, "lowpass", 20000);
    this.highpass = biquad(ctx, "highpass", 10);
    this.fader = ctx.createGain();
    this.cross = ctx.createGain();
    this.echoSend = ctx.createGain();
    this.echoSend.gain.value = 0;
    this.reverbSend = ctx.createGain();
    this.reverbSend.gain.value = 0;
    this.meter = ctx.createAnalyser();
    this.meter.fftSize = 1024;
    this.meterData = new Float32Array(1024);

    this.trim
      .connect(this.low)
      .connect(this.mid)
      .connect(this.high)
      .connect(this.lowpass)
      .connect(this.highpass)
      .connect(this.fader)
      .connect(this.cross)
      .connect(engine.mix);
    this.highpass.connect(this.meter);
    this.cross.connect(this.echoSend).connect(engine.echo);
    this.cross.connect(this.reverbSend).connect(engine.reverb);
  }

  get other() {
    return this.engine.decks[1 - this.index];
  }

  send(type, data = {}) {
    this.engine.worklet?.port.postMessage({ type, deck: this.index, ...data });
  }

  get bpm() {
    return (this.track?.bpm ?? 0) * this.pitch;
  }

  get position() {
    const { pos, rate, at } = this.reported;
    const ahead = Math.min(0.05, (performance.now() - at) / 1000);
    return clamp(pos + rate * ahead, 0, this.duration);
  }

  /** Beats until the music stops, at the current spot. */
  get beatsLeft() {
    if (!this.track) return 0;
    return ((this.track.end ?? this.duration) - this.position) * (this.track.bpm / 60);
  }

  snap(seconds) {
    const beat = 60 / this.track.bpm;
    const n = Math.round((seconds - this.track.offset) / beat);
    return clamp(this.track.offset + n * beat, 0, this.duration);
  }

  // ---------- loading ----------

  /** Resolves true once this track is on the deck, false if another replaced it. */
  async load(track) {
    const token = ++this.loadToken;
    this.loadingTrack = track;
    this.engine.changed();
    try {
      await this.engine.ready;
      const { left, right, wave, stems } = await this.engine.library.open(track);
      if (token !== this.loadToken) return false;
      this.track = track;
      this.wave = wave;
      this.duration = left.length / this.engine.ctx.sampleRate;
      this.cue = track.offset;
      this.hotcues = [null, null, null, null];
      this.loop = null;
      this.synced = false;
      this.split = null;
      this.hasStems = Boolean(stems);
      this.reported = { pos: track.offset, rate: 0, at: performance.now() };
      this.resetStems();
      this.setPitch(1);
      this.trim.gain.setTargetAtTime(track.gain ?? 1, this.engine.ctx.currentTime, 0.01);
      const { bpm, offset } = track;
      this.engine.worklet.port.postMessage(
        { type: "load", deck: this.index, left, right, stems, bpm, offset, start: offset },
        [left.buffer, right.buffer],
      );
      this.send("play", { on: this.playing });
      if (this.playing && this.other.playing) this.sync();
      return true;
    } finally {
      if (token === this.loadToken) this.loadingTrack = null;
      this.engine.changed();
    }
  }

  /** The tempo or the first beat was corrected by hand. */
  regrid() {
    const { bpm, offset } = this.track;
    this.send("grid", { bpm, offset });
    this.loop = null;
    this.send("loop", { on: false });
    this.engine.changed();
  }

  // ---------- transport ----------

  setPlaying(on) {
    // Pressing play on a deck that is still loading starts it once it's ready.
    if ((!this.track && !this.loadingTrack) || this.playing === on) return;
    this.playing = on;
    this.engine.resume();
    this.send("play", { on });
    if (on && this.synced) this.align();
    this.engine.changed();
  }

  toggle() {
    this.setPlaying(!this.playing);
  }

  /** Playing: go back to the cue point and stop. Stopped: set it here. */
  pressCue() {
    if (!this.track) return;
    if (this.playing) this.setPlaying(false);
    else this.cue = this.snap(this.position);
    this.seek(this.cue);
    this.engine.changed();
  }

  seek(seconds) {
    if (!this.track) return;
    const at = clamp(seconds, 0, this.duration);
    this.reported = { pos: at, rate: 0, at: performance.now() };
    this.send("seek", { seconds: at });
    if (this.playing && this.synced) this.align();
  }

  // ---------- tempo ----------

  setPitch(value) {
    this.pitch = clamp(value, 1 - PITCH_RANGE, 1 + PITCH_RANGE);
    this.send("pitch", { value: this.pitch });
    // A synced deck follows the one it is synced to.
    if (this.other?.synced && this.other.track) {
      const ratio = tempoRatio(this.other.track.bpm, this.bpm, PITCH_RANGE);
      if (ratio) {
        this.other.pitch = ratio;
        this.other.send("pitch", { value: ratio });
      } else {
        this.other.synced = false;
      }
    }
  }

  ratioToOther() {
    if (!this.track || !this.other.track) return null;
    return tempoRatio(this.track.bpm, this.other.bpm, PITCH_RANGE);
  }

  align() {
    if (this.other.playing) this.send("sync", { pitch: this.pitch });
  }

  /** Follow the other deck's tempo and beat. False when they're too far apart. */
  sync() {
    const ratio = this.ratioToOther();
    if (!ratio) return false;
    this.other.synced = false; // only one can follow
    this.pitch = ratio;
    this.synced = true;
    this.send("pitch", { value: ratio });
    if (this.playing) this.align();
    this.engine.changed();
    return true;
  }

  unsync() {
    this.synced = false;
    this.engine.changed();
  }

  setKeyLock(on) {
    this.keyLock = on;
    this.send("keylock", { on });
    this.engine.changed();
  }

  // ---------- cues and loops ----------

  pressHotcue(slot) {
    if (!this.track) return;
    if (this.hotcues[slot] == null) this.hotcues[slot] = this.snap(this.position);
    else this.send("hotcue", { seconds: this.hotcues[slot] });
    this.engine.changed();
  }

  clearHotcue(slot) {
    this.hotcues[slot] = null;
    this.engine.changed();
  }

  toggleLoop(beats) {
    if (!this.track) return;
    if (this.loop?.beats === beats) {
      this.loop = null;
      this.send("loop", { on: false });
    } else {
      const { bpm, offset } = this.track;
      const beat = 60 / bpm;
      const n = Math.floor((this.position - offset) / beat + 0.05);
      const start = this.loop?.start ?? Math.max(0, offset + n * beat);
      const end = Math.min(this.duration, start + beats * beat);
      this.loop = { beats, start, end };
      this.send("loop", { on: true, start, end });
      if (this.position >= end) this.send("hotcue", { seconds: start });
    }
    this.engine.changed();
  }

  // ---------- scratching ----------

  scratchStart() {
    if (!this.track) return;
    this.engine.resume();
    this.send("scratch", { on: true });
  }

  scratchMove(seconds) {
    this.send("nudge", { seconds });
  }

  scratchEnd() {
    this.send("scratch", { on: false });
  }

  // ---------- stems ----------

  attachStems(stems) {
    this.hasStems = true;
    this.split = null;
    this.send("stems", { stems });
    this.sendLevels();
    this.engine.changed();
  }

  setStem(name, level) {
    this.stems[name] = clamp(level, 0, 1);
    this.sendLevels();
    this.engine.changed();
  }

  /** Vocals alone, or everything back if they already are. */
  toggleAcapella() {
    const alone = STEMS.every((s) => (s === "vocals") === this.stems[s] > 0);
    this.stems = alone ? { ...ALL_ON } : { vocals: 1, drums: 0, bass: 0, other: 0 };
    this.sendLevels();
    this.engine.changed();
  }

  resetStems() {
    this.stems = { ...ALL_ON };
    this.sendLevels();
  }

  sendLevels() {
    const levels = {};
    for (const name of STEMS) levels[name] = this.stems[name] * this.auto[name];
    this.send("levels", { levels });
  }

  // ---------- channel ----------

  /** Used by transitions. Leaves the person's own settings alone. */
  setAuto(values) {
    Object.assign(this.auto, values);
    this.sendLevels();
    this.applyLow();
    this.applyFilter();
  }

  resetAuto() {
    this.setAuto({ ...ALL_ON, low: 0, echo: 0 });
  }

  setEq(band, value) {
    if (band === "low") {
      this.knobs.low = value;
      this.applyLow();
    } else {
      this.turn(band, value);
    }
  }

  applyLow() {
    this.turn("low", clamp(this.knobs.low + this.auto.low, -1, 1));
  }

  turn(band, value) {
    // value is -1..1: a deep cut one way, a mild boost the other.
    const db = value < 0 ? value * 28 : value * 6;
    this[band].gain.setTargetAtTime(db, this.engine.ctx.currentTime, 0.02);
  }

  setFader(value) {
    this.fader.gain.setTargetAtTime(value ** 1.6, this.engine.ctx.currentTime, 0.012);
  }

  setFilter(value) {
    this.knobs.filter = value;
    this.applyFilter();
  }

  /** The camera picture is an FX pad. It adds to the knob and springs back. */
  setPad(filter, echo) {
    this.pad = { filter, echo };
    this.applyFilter();
  }

  applyFilter() {
    const now = this.engine.ctx.currentTime;
    const v = clamp(this.knobs.filter + this.pad.filter, -1, 1);
    const amount = Math.abs(v) < 0.04 ? 0 : v;
    this.lowpass.frequency.setTargetAtTime(
      amount < 0 ? 20000 * (200 / 20000) ** -amount : 20000, now, 0.03);
    this.highpass.frequency.setTargetAtTime(
      amount > 0 ? 20 * (4500 / 20) ** amount : 10, now, 0.03);
    const q = 0.7 + Math.abs(amount) * 4;
    this.lowpass.Q.setTargetAtTime(amount < 0 ? q : 0.7, now, 0.05);
    this.highpass.Q.setTargetAtTime(amount > 0 ? q : 0.7, now, 0.05);
    const echo = Math.max(this.pad.echo, this.auto.echo);
    this.echoSend.gain.setTargetAtTime(echo * 0.8, now, 0.04);
    this.reverbSend.gain.setTargetAtTime(echo * 0.5, now, 0.06);
  }

  level() {
    this.meter.getFloatTimeDomainData(this.meterData);
    let peak = 0;
    for (const v of this.meterData) peak = Math.max(peak, Math.abs(v));
    return peak;
  }
}

export class Engine {
  constructor() {
    this.listeners = new Set();
    // The stem model only understands 44.1 kHz, so everything runs at that rate.
    const ctx = (this.ctx = new AudioContext({ latencyHint: "interactive", sampleRate: 44100 }));
    this.mix = ctx.createGain();
    this.master = ctx.createGain();

    this.echo = ctx.createDelay(1.5);
    this.echo.delayTime.value = 0.37;
    const echoTone = biquad(ctx, "bandpass", 1300, 0.4);
    const feedback = ctx.createGain();
    feedback.gain.value = 0.5;
    this.echo.connect(echoTone).connect(feedback).connect(this.echo);
    this.reverb = ctx.createConvolver();
    this.reverb.buffer = makeReverb(ctx);

    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -4;
    limiter.knee.value = 2;
    limiter.ratio.value = 16;
    limiter.attack.value = 0.003;
    limiter.release.value = 0.1;
    for (const node of [this.mix, echoTone, this.reverb]) node.connect(limiter);
    limiter.connect(this.master).connect(ctx.destination);
    this.limiter = limiter;
    this.noise = makeNoise(ctx, 0.5);

    this.library = new Library(ctx, () => this.changed());
    this.decks = [];
    this.decks.push(new Deck(this, 0), new Deck(this, 1));
    this.setCrossfader(0);
    this.setMaster(0.8);
    this.splitter = null;
    this.ready = this.start();
  }

  async start() {
    await this.ctx.audioWorklet.addModule(new URL("./deck-worklet.js", import.meta.url));
    this.worklet = new AudioWorkletNode(this.ctx, "lumen-decks", {
      numberOfInputs: 0,
      numberOfOutputs: 2,
      outputChannelCount: [2, 2],
    });
    this.worklet.port.onmessage = ({ data }) => {
      if (data.decks) {
        const at = performance.now();
        data.decks.forEach((d, i) => (this.decks[i].reported = { ...d, at }));
      } else {
        this.decks[data.launched].playing = true;
        this.decks[data.launched].onLaunch?.();
        this.changed();
      }
    };
    this.decks.forEach((deck, i) => this.worklet.connect(deck.trim, i));
  }

  onChange(fn) {
    this.listeners.add(fn);
  }

  /** Tell the page to refresh, once, however many things changed together. */
  changed() {
    if (this.telling) return;
    this.telling = true;
    queueMicrotask(() => {
      this.telling = false;
      for (const fn of this.listeners) fn();
    });
  }

  resume() {
    if (this.ctx.state !== "running") return this.ctx.resume();
  }

  // ---------- stems ----------

  /** Split the song on this deck. Reports progress on every deck holding it. */
  async splitStems(deck) {
    const { track } = deck;
    if (!track || track.hasStems || deck.split) return;
    const holders = () => this.decks.filter((d) => d.track === track);
    const show = (split) => {
      for (const d of holders()) d.split = split;
      this.changed();
    };
    show({ stage: "waiting", share: 0 });
    try {
      const { left, right } = await this.library.decode(track);
      const stems = await this.runSplitter(left, right, show);
      // Each deck hands its copy to the audio thread, so attach before saving.
      for (const d of holders()) d.attachStems(stems);
      await this.library.keepStems(track, stems);
    } catch (error) {
      show(null);
      throw error;
    }
  }

  runSplitter(left, right, onProgress) {
    if (!this.splitter) {
      this.splitter = new Worker(new URL("./stems-worker.js", import.meta.url), {
        type: "module",
      });
      this.splitJobs = new Map();
      this.splitter.onmessage = ({ data }) => {
        const job = this.splitJobs.get(data.id);
        if (data.type === "progress") return job.onProgress(data);
        this.splitJobs.delete(data.id);
        if (data.type === "done") job.resolve(data.stems);
        else job.reject(new Error(data.message));
      };
      this.splitter.onerror = (event) => {
        for (const job of this.splitJobs.values()) job.reject(new Error(event.message));
        this.splitter = null;
      };
    }
    return new Promise((resolve, reject) => {
      const id = crypto.randomUUID();
      this.splitJobs.set(id, { resolve, reject, onProgress });
      this.splitter.postMessage({ id, left, right }, [left.buffer, right.buffer]);
    });
  }

  // ---------- mixer ----------

  setCrossfader(value) {
    // -1 is deck A, 1 is deck B. Equal power, both full in the middle.
    const now = this.ctx.currentTime;
    const a = value <= 0 ? 1 : Math.cos((value * Math.PI) / 2);
    const b = value >= 0 ? 1 : Math.cos((value * Math.PI) / 2);
    this.decks[0].cross.gain.setTargetAtTime(a, now, 0.01);
    this.decks[1].cross.gain.setTargetAtTime(b, now, 0.01);
  }

  setMaster(value) {
    this.master.gain.setTargetAtTime(value ** 1.5, this.ctx.currentTime, 0.02);
  }

  matchEchoTo(deck) {
    if (!deck.bpm) return;
    this.echo.delayTime.setTargetAtTime(
      Math.min(1.4, (60 / deck.bpm) * 0.75), this.ctx.currentTime, 0.1);
  }

  // ---------- recording ----------

  startRecording() {
    this.tape ??= this.ctx.createMediaStreamDestination();
    this.master.connect(this.tape);
    const type = ["audio/webm;codecs=opus", "audio/mp4"].find((t) =>
      MediaRecorder.isTypeSupported(t));
    const parts = [];
    this.recorder = new MediaRecorder(this.tape.stream, {
      mimeType: type,
      audioBitsPerSecond: 256000,
    });
    this.recorder.ondataavailable = (e) => parts.push(e.data);
    this.recorder.finished = new Promise((resolve) => {
      this.recorder.onstop = () => resolve(new Blob(parts, { type: type?.split(";")[0] }));
    });
    this.recorder.start(1000);
  }

  async stopRecording() {
    const { recorder } = this;
    this.recorder = null;
    recorder.stop();
    this.master.disconnect(this.tape);
    return recorder.finished;
  }

  // ---------- drop ----------

  drop() {
    this.resume();
    const { ctx } = this;
    const t = ctx.currentTime;
    const boom = ctx.createGain();
    boom.gain.setValueAtTime(1e-4, t);
    boom.gain.exponentialRampToValueAtTime(0.9, t + 0.012);
    boom.gain.exponentialRampToValueAtTime(1e-4, t + 0.7);
    boom.connect(this.limiter);
    for (const [from, to, time] of [[150, 36, 0.55], [90, 42, 0.4]]) {
      const osc = ctx.createOscillator();
      osc.frequency.setValueAtTime(from, t);
      osc.frequency.exponentialRampToValueAtTime(to, t + time);
      osc.connect(boom);
      osc.start(t);
      osc.stop(t + 0.72);
    }
    const hiss = ctx.createBufferSource();
    hiss.buffer = this.noise;
    const tone = biquad(ctx, "bandpass", 1600, 0.6);
    tone.frequency.setValueAtTime(1600, t);
    tone.frequency.exponentialRampToValueAtTime(140, t + 0.28);
    const fade = ctx.createGain();
    fade.gain.setValueAtTime(0.55, t);
    fade.gain.exponentialRampToValueAtTime(1e-4, t + 0.3);
    hiss.connect(tone).connect(fade).connect(this.limiter);
    hiss.start(t);
    hiss.stop(t + 0.32);
  }
}
