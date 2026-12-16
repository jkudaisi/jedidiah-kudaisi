// Mixes from one deck into the other on the beat, and can keep a set going.

export const STYLES = {
  blend: "Bass swap",
  stems: "Stem swap",
  echo: "Echo out",
};

const smooth = (v) => {
  const t = Math.min(1, Math.max(0, v));
  return t * t * (3 - 2 * t);
};
/** 0 before `from`, 1 after `to`, smooth between. */
const ramp = (p, from, to) => smooth((p - from) / (to - from));

/**
 * What each deck should be doing at point p (0..1) of a transition.
 * cross runs 0 (all outgoing) to 1 (all incoming); 0.5 is both at full.
 */
const PLANS = {
  blend: (p) => ({
    cross: ramp(p, 0, 0.35) * 0.5 + ramp(p, 0.65, 1) * 0.5,
    // Never two basslines at once: they trade places in the middle.
    from: { low: -ramp(p, 0.48, 0.52) },
    to: { low: ramp(p, 0.48, 0.52) - 1 },
  }),
  stems: (p) => ({
    cross: ramp(p, 0, 0.05) * 0.5 + ramp(p, 0.95, 1) * 0.5,
    from: {
      drums: 1 - ramp(p, 0.3, 0.5),
      bass: 1 - ramp(p, 0.48, 0.52),
      other: 1 - ramp(p, 0.55, 0.85),
      vocals: 1 - ramp(p, 0.65, 0.75),
    },
    to: {
      drums: ramp(p, 0, 0.25),
      bass: ramp(p, 0.48, 0.52),
      other: ramp(p, 0.3, 0.6),
      vocals: ramp(p, 0.75, 0.85),
    },
  }),
  echo: (p) => ({
    cross: p < 1 ? 0 : 1,
    from: { echo: ramp(p, 0, 0.8), low: -ramp(p, 0.4, 1) },
    to: {},
  }),
};

export class Mixer {
  constructor(engine, { moveCrossfader, say }) {
    this.engine = engine;
    this.moveCrossfader = moveCrossfader;
    this.say = say;
    this.style = "blend";
    this.beats = 32;
    this.active = null;
    this.autopilot = false;
    this.played = new Set();
    this.picking = false;
    setInterval(() => this.tick(), 40);
  }

  /** The deck people are hearing most, or null when nothing plays. */
  get lead() {
    const playing = this.engine.decks.filter((d) => d.playing);
    if (playing.length < 2) return playing[0] ?? null;
    return playing.find((d) => !d.synced) ?? playing[0];
  }

  start(from = this.lead) {
    if (this.active) return false;
    if (!from) {
      this.say("Play a track first");
      return false;
    }
    const to = from.other;
    if (!to.track || to.loadingTrack) {
      this.say(`Load a track on deck ${"AB"[to.index]} first`);
      return false;
    }
    let { style } = this;
    const ratio = to.ratioToOther();
    if (!ratio && style !== "echo") {
      style = "echo";
      this.say("Tempos are too far apart to blend, so echoing out instead");
    }
    if (style === "stems" && !(from.hasStems && to.hasStems)) {
      style = "blend";
      this.say("Stem swap needs stems on both decks. Using a bass swap");
    }
    const beats = style === "echo" ? 8 : this.beats;
    this.active = { from, to, style, beats, started: null, span: 0 };
    this.engine.matchEchoTo(from);

    if (style === "echo") {
      // The next track comes in fresh, at its own speed, when the echo takes over.
      if (to.playing) to.setPlaying(false);
      this.begin();
    } else {
      to.setAuto(PLANS[style](0).to);
      this.setCross(0);
      if (to.playing) {
        // Already running by hand: just make sure it's in time.
        to.sync();
        this.begin();
      } else {
        to.other.synced = false;
        to.synced = true;
        to.pitch = ratio;
        to.onLaunch = () => {
          to.onLaunch = null;
          if (this.active?.to === to) this.begin();
        };
        to.send("launch", { seconds: to.cue, pitch: ratio });
      }
    }
    this.engine.changed();
    return true;
  }

  begin() {
    const { active } = this;
    active.started = this.engine.ctx.currentTime;
    active.span = (active.beats * 60) / active.from.bpm;
  }

  setCross(share) {
    const { to } = this.active;
    const towards = to.index === 1 ? 1 : -1;
    this.moveCrossfader((share * 2 - 1) * towards);
  }

  get progress() {
    if (!this.active) return 0;
    const { started, span } = this.active;
    return started == null ? 0 : Math.min(1, (this.engine.ctx.currentTime - started) / span);
  }

  tick() {
    if (this.active?.started != null) this.step();
    else if (!this.active && this.autopilot) this.plan();
  }

  step() {
    const { from, to, style } = this.active;
    const p = this.progress;
    if (!from.playing || (!to.playing && style !== "echo")) return this.cancel();
    const plan = PLANS[style](p);
    from.setAuto(plan.from);
    to.setAuto(plan.to);
    this.setCross(plan.cross);
    if (p < 1) return;

    if (style === "echo") {
      to.setPitch(1);
      to.seek(to.cue);
      to.setPlaying(true);
    }
    from.setPlaying(false);
    to.synced = false;
    const done = this.active;
    this.active = null;
    to.resetAuto();
    // Let the last echo ring out before the old deck goes back to normal.
    setTimeout(() => {
      if (this.active?.from !== done.from) done.from.resetAuto();
    }, 400);
    this.engine.changed();
  }

  /** Stop helping and leave everything as it is now, with both decks whole. */
  cancel() {
    if (!this.active) return;
    const { from, to } = this.active;
    this.active = null;
    to.onLaunch = null;
    if (!to.playing) to.send("play", { on: false }); // forget a launch still waiting
    from.resetAuto();
    to.resetAuto();
    this.engine.changed();
  }

  // ---------- autopilot ----------

  setAutopilot(on) {
    this.autopilot = on;
    this.played.clear();
    if (on && !this.lead) {
      const [a, b] = this.engine.decks;
      (a.track ? a : b).setPlaying(true);
    }
    this.engine.changed();
  }

  plan() {
    const { lead } = this;
    if (!lead?.track || lead.other.playing || lead.loadingTrack || lead.loop) return;
    const next = lead.other;
    this.played.add(lead.track.id);
    const fresh = next.track && !this.played.has(next.track.id);
    if (!fresh) {
      if (!next.loadingTrack && !this.picking && lead.beatsLeft < this.beats + 96) this.pick(lead);
      return;
    }
    if (!next.loadingTrack && lead.beatsLeft <= this.beats + 8) this.start(lead);
  }

  async pick(lead) {
    const { library } = this.engine;
    const choose = () =>
      library
        .list({ against: { ...lead.track, bpm: lead.bpm } })
        .find(({ track }) => track.ready && !this.played.has(track.id))?.track;
    let track = choose();
    if (!track) {
      // Been through everything: start over, but never straight into the same song.
      this.played = new Set([lead.track.id]);
      track = choose();
    }
    if (!track) return;
    this.picking = true;
    try {
      await lead.other.load(track);
    } catch (error) {
      console.error(error);
      this.played.add(track.id); // skip it and try another
    } finally {
      this.picking = false;
    }
  }
}
