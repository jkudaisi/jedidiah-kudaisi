// Both decks run in one processor so they can be lined up to the sample.
// It handles what buffer source nodes can't: scratching backwards, muting
// stems, and changing tempo without changing key.

const SCRATCH_LAG = 0.03; // seconds for the record to catch up with the hand

// Key lock plays short grains at normal speed and hops between them.
const GRAIN = 1536;
const BLEND = 512;
const SEARCH = 512;

class Deck {
  constructor() {
    this.mix = null; // [left, right]
    this.stems = null; // { drums, bass, vocals }: 16-bit pairs, or null
    this.length = 0;
    this.pos = 0;
    this.rate = 0;
    this.pitch = 1;
    this.playing = false;
    this.scratching = false;
    this.target = 0;
    this.loop = null;
    this.bpm = 120;
    this.offset = 0;
    this.keyLock = true;
    this.grain = null;
    this.last = [0, 0];
    this.click = [0, 0];
    this.smoothJump = false;
    this.launch = null;
    this.parts = [];
    // Level of each stem. "other" is the song minus the rest.
    this.want = { drums: 1, bass: 1, vocals: 1, other: 1 };
    this.have = { drums: 1, bass: 1, vocals: 1, other: 1 };
    this.whole = true;
  }

  get beat() {
    return (60 / this.bpm) * sampleRate;
  }

  get beats() {
    return (this.pos - this.offset) / this.beat;
  }

  load(msg) {
    this.mix = [msg.left, msg.right];
    this.length = msg.left.length;
    this.setGrid(msg);
    this.setStems(msg.stems);
    this.loop = null;
    this.launch = null;
    this.scratching = false;
    this.jump(msg.start * sampleRate);
  }

  setGrid({ bpm, offset }) {
    this.bpm = bpm;
    this.offset = offset * sampleRate;
  }

  setStems(stems) {
    this.stems = stems ?? null;
    this.parts = Object.entries(this.stems ?? {});
  }

  jump(pos) {
    this.pos = Math.min(Math.max(0, pos), Math.max(0, this.length - 1));
    this.grain = null;
    this.smoothJump = true;
  }

  /** One sample of one channel, with the stem levels applied. */
  sample(ch, i) {
    const v = this.mix[ch][i] ?? 0;
    if (this.whole) return v;
    const { have } = this;
    let out = v * have.other;
    for (const [name, pair] of this.parts) {
      out += ((pair[ch][i] ?? 0) / 32767) * (have[name] - have.other);
    }
    return out;
  }

  between(ch, pos) {
    const i = Math.floor(pos);
    const f = pos - i;
    const b = this.sample(ch, i);
    if (f === 0) return b;
    const a = this.sample(ch, i - 1);
    const c = this.sample(ch, i + 1);
    const d = this.sample(ch, i + 2);
    return (
      b + 0.5 * f * (c - a + f * (2 * a - 5 * b + 4 * c - d + f * (3 * (b - c) + d - a)))
    );
  }

  /** Where near `near` does the song best continue what `from` is playing? */
  match(from, near) {
    const left = this.mix[0];
    const right = this.mix[1];
    const score = (at) => {
      let dot = 0;
      let energy = 1e-9;
      for (let i = 0; i < BLEND; i += 4) {
        const a = (left[from + i] ?? 0) + (right[from + i] ?? 0);
        const b = (left[at + i] ?? 0) + (right[at + i] ?? 0);
        dot += a * b;
        energy += b * b;
      }
      return dot / Math.sqrt(energy);
    };
    let best = near;
    let top = score(near);
    const tryAt = (at) => {
      const s = score(at);
      if (s > top) {
        top = s;
        best = at;
      }
    };
    for (let d = -SEARCH; d <= SEARCH; d += 8) tryAt(near + d);
    const middle = best;
    for (let d = -7; d <= 7; d++) tryAt(middle + d);
    return best;
  }

  stepGrain() {
    let g = this.grain;
    if (!g) {
      const at = Math.round(this.pos);
      g = this.grain = { at, old: at, age: BLEND };
      this.smoothJump = true;
    } else if (g.age >= GRAIN) {
      const next = this.match(g.at, Math.round(this.pos));
      g.old = g.at;
      g.at = next;
      g.age = 0;
    }
    return g;
  }

  render(out) {
    if (!this.mix) return;
    const catchUp = 1 / (SCRATCH_LAG * sampleRate);
    // Motor: quick to start, a short vinyl brake on stop, instant under the hand.
    const ease = this.scratching ? 0.006 : this.playing ? 0.002 : 0.0004;
    const clickDecay = 1 - 1 / (0.003 * sampleRate);

    for (let i = 0; i < out[0].length; i++) {
      const wanted = this.scratching
        ? Math.max(-10, Math.min(10, (this.target - this.pos) * catchUp))
        : this.playing
          ? this.pitch
          : 0;
      this.rate += (wanted - this.rate) * ease;
      if (Math.abs(wanted - this.rate) < 1e-4) this.rate = wanted;

      this.moveLevels();
      const before = this.pos;
      this.pos += this.rate;
      if (this.playing && !this.scratching) this.wrap(before);
      if (this.pos < 0) this.pos = 0;
      if (this.pos > this.length - 1) this.pos = this.length - 1;

      const locked =
        this.keyLock && this.playing && !this.scratching &&
        this.rate === this.pitch && this.pitch !== 1;
      const g = locked ? this.stepGrain() : null;
      if (!locked && this.grain) {
        this.grain = null;
        this.smoothJump = true;
      }
      // A stopped record is silent, not a frozen sample value.
      const level = Math.min(1, Math.abs(this.rate) * 20);
      for (let ch = 0; ch < 2; ch++) {
        let v;
        if (g) {
          v = this.sample(ch, g.at);
          if (g.age < BLEND) {
            const mix = g.age / BLEND;
            v = v * mix + this.sample(ch, g.old) * (1 - mix);
          }
        } else {
          v = level && this.between(ch, this.pos) * level;
        }
        if (this.smoothJump) this.click[ch] = this.last[ch] - v;
        v += this.click[ch];
        this.click[ch] *= clickDecay;
        out[ch][i] = this.last[ch] = v;
      }
      this.smoothJump = false;
      if (g) {
        g.at++;
        g.old++;
        g.age++;
      }
    }
  }

  moveLevels() {
    if (!this.stems) {
      this.whole = true;
      return;
    }
    let whole = true;
    for (const name in this.want) {
      const gap = this.want[name] - this.have[name];
      this.have[name] = Math.abs(gap) < 1e-4 ? this.want[name] : this.have[name] + gap * 0.004;
      if (this.have[name] !== 1) whole = false;
    }
    this.whole = whole;
  }

  wrap(before) {
    const { loop } = this;
    let back = 0;
    if (loop && before < loop.end && this.pos >= loop.end) back = loop.end - loop.start;
    else if (this.pos >= this.length) back = this.length;
    if (!back) return;
    this.pos -= back;
    this.grain = null;
    this.smoothJump = true;
  }
}

class DecksProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.decks = [new Deck(), new Deck()];
    this.tick = 0;
    this.port.onmessage = ({ data }) => this.handle(data);
  }

  handle(msg) {
    const deck = this.decks[msg.deck];
    const other = this.decks[1 - msg.deck];
    switch (msg.type) {
      case "load":
        deck.load(msg);
        break;
      case "stems":
        deck.setStems(msg.stems);
        break;
      case "levels":
        Object.assign(deck.want, msg.levels);
        break;
      case "grid":
        deck.setGrid(msg);
        break;
      case "play":
        deck.playing = msg.on;
        deck.launch = null;
        break;
      case "pitch":
        deck.pitch = msg.value;
        // Small tempo changes shouldn't drop out of key lock while easing.
        if (deck.playing && !deck.scratching && deck.grain) deck.rate = msg.value;
        break;
      case "keylock":
        deck.keyLock = msg.on;
        break;
      case "seek":
        deck.jump(msg.seconds * sampleRate);
        break;
      case "hotcue": {
        // Land on the same part of the beat so a jump never falls out of time.
        const slip = deck.playing ? (deck.beats - Math.round(deck.beats)) * deck.beat : 0;
        deck.jump(msg.seconds * sampleRate + slip);
        break;
      }
      case "loop":
        deck.loop = msg.on
          ? { start: msg.start * sampleRate, end: msg.end * sampleRate }
          : null;
        break;
      case "scratch":
        if (msg.on && !deck.scratching) deck.target = deck.pos;
        deck.scratching = msg.on;
        break;
      case "nudge":
        deck.target = Math.min(
          deck.length - 1, Math.max(0, deck.target + msg.seconds * sampleRate));
        break;
      case "sync": {
        if (!deck.mix || !other.mix) break;
        this.setTempo(deck, msg.pitch);
        let gap = (other.beats - deck.beats) % 4;
        if (gap > 2) gap -= 4;
        if (gap < -2) gap += 4;
        let pos = deck.pos + gap * deck.beat;
        if (pos < 0) pos += 4 * deck.beat;
        deck.jump(pos);
        break;
      }
      case "launch":
        // Start from a point in the song, exactly on the other deck's next bar.
        this.setTempo(deck, msg.pitch);
        deck.launch = { from: msg.seconds * sampleRate, bar: Math.floor(other.beats / 4) + 1 };
        break;
    }
  }

  setTempo(deck, pitch) {
    deck.pitch = pitch;
    if (!deck.scratching) deck.rate = deck.playing ? pitch : deck.rate;
  }

  checkLaunch(index) {
    const deck = this.decks[index];
    const leader = this.decks[1 - index];
    if (!deck.launch) return;
    const late = leader.beats - deck.launch.bar * 4;
    if (late < 0 && leader.playing) return;
    deck.jump(deck.launch.from + (leader.playing && late < 1 ? late * deck.beat : 0));
    deck.playing = true;
    deck.rate = deck.pitch;
    deck.launch = null;
    this.port.postMessage({ launched: index });
  }

  process(_inputs, outputs) {
    this.checkLaunch(0);
    this.checkLaunch(1);
    this.decks.forEach((deck, i) => deck.render(outputs[i]));
    if (++this.tick % 4 === 0) {
      this.port.postMessage({
        decks: this.decks.map((d) => ({ pos: d.pos / sampleRate, rate: d.rate })),
      });
    }
    return true;
  }
}

registerProcessor("lumen-decks", DecksProcessor);
