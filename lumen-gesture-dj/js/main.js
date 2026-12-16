import { Engine, PITCH_RANGE, STEMS } from "./engine.js";
import { Mixer, STYLES } from "./transition.js";
import { buildCrate } from "./crate.js";
import { Camera } from "./camera.js";
import { HandCursors, HandTracker } from "./hands.js";
import { button, controlAt, fader, knob, register } from "./controls.js";
import {
  Platter, TURN, drawCursor, drawHand, drawMeter, drawOverview, drawWave, fit, handColour,
} from "./views.js";

const $ = (selector, root = document) => root.querySelector(selector);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const letterOf = (deck) => "AB"[deck.index];
const LOOPS = [1, 4, 8, 16];

const engine = new Engine();
const stage = $("#stage");
const cameraBox = $("#camera");
const video = $("#video");
const guide = $("#guide");

// ---------- messages under the camera ----------

const coach = $("#coach");
let sayUntil = 0;
let hasPinched = false;
let tracking = "off"; // off | loading | on | failed

function say(text) {
  coach.textContent = text;
  sayUntil = performance.now() + 2600;
}

function updateCoach(now) {
  if (now < sayUntil) return;
  let text = "";
  if (tracking === "on") {
    if (!cursors.slots.some(Boolean)) text = "Hold a hand up where the camera can see it";
    else if (!hasPinched) text = "Put the ring on a play button, then touch thumb to finger";
    else if (!engine.decks.some((d) => d.playing)) text = "Pinch play on either deck";
  }
  if (coach.textContent !== text) coach.textContent = text;
}

// ---------- decks ----------

const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

/** Fills in one deck and returns the function that redraws it each frame. */
function buildDeck(root, deck) {
  const letter = letterOf(deck);
  root.innerHTML = `
    <div class="deck-head">
      <div class="title"><b></b><span></span></div>
      <button class="browse" type="button" aria-label="Choose a track for deck ${letter}">Tracks</button>
    </div>
    <canvas class="overview" aria-hidden="true"></canvas>
    <div class="turntable">
      <canvas class="platter" role="img" aria-label="Record on deck ${letter}. Drag to scratch."></canvas>
      <div class="pitch">
        <output></output><div></div>
        <button class="keylock" type="button" aria-label="Key lock, deck ${letter}">Key</button>
      </div>
    </div>
    <div class="transport">
      <button class="cue" type="button" aria-label="Cue deck ${letter}">Cue</button>
      <button class="play" type="button"></button>
      <button class="sync" type="button" aria-label="Sync deck ${letter}">Sync</button>
    </div>
    <div class="stems">
      <button class="split" type="button"></button>
      ${STEMS.map((s) => `<button class="stem" type="button">${s}</button>`).join("")}
      <button class="solo" type="button" aria-label="Vocals only, deck ${letter}">Acapella</button>
    </div>
    <div class="pads">
      ${deck.hotcues.map(() => `<button class="hot" type="button"></button>`).join("")}
      ${LOOPS.map((n) => `<button class="loop" type="button" aria-label="Loop ${n} beats, deck ${letter}">Loop ${n}</button>`).join("")}
    </div>`;

  const crate = buildCrate(root, deck, {
    say,
    onPick: (track) => deck.load(track).catch(loadFailed),
  });
  const play = $(".play", root);
  button($(".browse", root), () => crate.show(true));
  button($(".cue", root), () => deck.pressCue());
  button(play, () => deck.toggle());
  const syncButton = $(".sync", root);
  button(syncButton, () => sync(deck));
  const keylock = $(".keylock", root);
  button(keylock, () => deck.setKeyLock(!deck.keyLock));

  // Press a stem to mute it, or hold it and move up or down to set its level.
  const splitButton = $(".split", root);
  button(splitButton, () => {
    engine.resume();
    engine.splitStems(deck).catch((error) => {
      console.error(error);
      say("The stems couldn't be made. Check your connection and try again.");
    });
  });
  const stems = [...root.querySelectorAll(".stem")];
  stems.forEach((el, i) => {
    const stem = STEMS[i];
    const flip = () => deck.setStem(stem, deck.stems[stem] > 0 ? 0 : 1);
    let from;
    el.addEventListener("click", (e) => e.detail === 0 && flip());
    register(el, {
      grab: (p) => (from = { y: p.y, level: deck.stems[stem], moved: false }),
      move: (p) => {
        if (!from.moved && Math.abs(p.y - from.y) < 14) return;
        from.moved = true;
        deck.setStem(stem, from.level + (from.y - p.y) / 120);
      },
      release: () => from.moved || flip(),
    });
  });
  const solo = $(".solo", root);
  button(solo, () => deck.toggleAcapella());

  const hots = [...root.querySelectorAll(".hot")];
  hots.forEach((el, i) => {
    button(el, () => deck.pressHotcue(i));
    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      deck.clearHotcue(i);
    });
  });
  const loops = [...root.querySelectorAll(".loop")];
  loops.forEach((el, i) => button(el, () => deck.toggleLoop(LOOPS[i])));

  const pitchText = (v) => `${v >= 1 ? "+" : ""}${((v - 1) * 100).toFixed(1)}`;
  const pitch = fader($(".pitch div", root), {
    label: `Pitch, deck ${letter}`,
    min: 1 - PITCH_RANGE,
    max: 1 + PITCH_RANGE,
    value: 1,
    step: 0.002,
    invert: true, // like a real deck: down is faster
    format: (v) => `${pitchText(v)}%`,
    onChange: (v) => {
      deck.synced = false; // taking hold of the pitch takes it off sync
      deck.setPitch(v);
      engine.changed();
    },
  });

  // Scratching: the record follows the angle your hand sweeps around the middle.
  const platterCanvas = $(".platter", root);
  const platter = new Platter(platterCanvas, deck);
  let lastAngle;
  const angleAt = (p) => {
    const r = platterCanvas.getBoundingClientRect();
    return Math.atan2(p.y - (r.top + r.height / 2), p.x - (r.left + r.width / 2));
  };
  const hold = register(platterCanvas, {
    grab: (p) => {
      lastAngle = angleAt(p);
      deck.scratchStart();
    },
    move: (p) => {
      const angle = angleAt(p);
      let turned = angle - lastAngle;
      if (turned > Math.PI) turned -= 2 * Math.PI;
      if (turned < -Math.PI) turned += 2 * Math.PI;
      lastAngle = angle;
      deck.scratchMove(turned / TURN);
    },
    release: () => deck.scratchEnd(),
  });

  const overview = $(".overview", root);
  const seek = (p) => {
    const r = overview.getBoundingClientRect();
    deck.seek(clamp((p.x - r.left) / r.width, 0, 1) * deck.duration);
  };
  register(overview, { grab: seek, move: seek });

  root.addEventListener("dragover", (e) => e.preventDefault());
  root.addEventListener("drop", (e) => {
    e.preventDefault();
    const [file] = e.dataTransfer.files;
    if (file) loadFile(deck, file);
  });

  const name = $(".title b", root);
  const meta = $(".title span", root);
  const pitchOut = $(".pitch output", root);
  const refresh = () => {
    name.textContent = deck.loadingTrack
      ? `Loading ${deck.loadingTrack.name}`
      : (deck.track?.name ?? "No track");
    root.classList.toggle("has-stems", deck.hasStems);
    splitButton.disabled = !deck.track || Boolean(deck.split);
    splitButton.textContent = splitText(deck.split);
    splitButton.style.setProperty("--done", deck.split?.share ?? 0);
    stems.forEach((el, i) => {
      const level = deck.stems[STEMS[i]];
      el.style.setProperty("--level", level);
      el.setAttribute("aria-pressed", level > 0);
    });
    solo.classList.toggle("lit", STEMS.every((s) => (s === "vocals") === deck.stems[s] > 0));
    syncButton.classList.toggle("lit", deck.synced);
    syncButton.setAttribute("aria-pressed", deck.synced);
    keylock.classList.toggle("lit", deck.keyLock);
    keylock.setAttribute("aria-pressed", deck.keyLock);
    root.classList.toggle("playing", deck.playing);
    play.textContent = deck.playing ? "Pause" : "Play";
    play.setAttribute("aria-label", `${play.textContent} deck ${letter}`);
    hots.forEach((el, i) => {
      const set = deck.hotcues[i] != null;
      el.classList.toggle("lit", set);
      el.textContent = `${set ? "Cue" : "Set"} ${i + 1}`;
      el.setAttribute("aria-label", `${set ? "Jump to" : "Set"} cue ${i + 1}, deck ${letter}`);
    });
    loops.forEach((el, i) => {
      const on = deck.loop?.beats === LOOPS[i];
      el.classList.toggle("lit", on);
      el.setAttribute("aria-pressed", on);
    });
    if (pitch.value !== deck.pitch) pitch.set(deck.pitch, false);
    pitchOut.textContent = pitchText(deck.pitch);
  };
  engine.onChange(refresh);
  refresh();

  return () => {
    platter.draw(hold.holder != null);
    drawOverview(overview, deck);
    const text = deck.track
      ? `${deck.bpm.toFixed(1)} BPM   ${deck.track.key}   -${clock(deck.duration - deck.position)}`
      : "";
    if (meta.textContent !== text) meta.textContent = text;
  };
}

function splitText(split) {
  if (!split) return "Split into stems";
  const percent = `${Math.round(split.share * 100)}%`;
  switch (split.stage) {
    case "download":
      return `Getting the stem splitter, first time only: ${percent}`;
    case "split":
      return split.device === "cpu"
        ? `Splitting: ${percent} (slow, no graphics card)`
        : `Splitting into stems: ${percent}`;
    default:
      return "Getting ready to split";
  }
}

function sync(deck) {
  if (deck.synced) return deck.unsync();
  if (deck.sync()) return;
  const { other } = deck;
  if (deck.track && other.track) {
    say(`Too far apart to sync: ${Math.round(deck.track.bpm)} and ${Math.round(other.bpm)} BPM`);
  }
}

function loadFailed(error) {
  console.error(error);
  say(
    error?.name === "EncodingError"
      ? "This browser can't play that file. Try an MP3, WAV or M4A."
      : "That track didn't load. Try it again.",
  );
}

/** A file dragged onto a deck joins the library and goes straight on. */
function loadFile(deck, file) {
  const [track] = engine.library.addFiles([file]);
  if (track) deck.load(track).catch(loadFailed);
  else say("That isn't an audio file");
}

const drawDecks = engine.decks.map((deck) => buildDeck($(`[data-deck="${deck.index}"]`), deck));

// ---------- mixer ----------

const drawChannels = engine.decks.map((deck) => {
  const root = $(`[data-channel="${deck.index}"]`);
  const letter = letterOf(deck);
  root.innerHTML = `
    <div class="knobs"><div></div><div></div><div></div><div></div></div>
    <div class="level"><canvas aria-hidden="true"></canvas><div></div></div>`;
  const [high, filter, mid, low] = $(".knobs", root).children;
  for (const [host, short, band] of [[high, "High", "high"], [mid, "Mid", "mid"], [low, "Low", "low"]]) {
    knob(host, {
      label: { short, full: `${short} EQ, deck ${letter}` },
      onChange: (v) => deck.setEq(band, v),
    });
  }
  knob(filter, {
    label: { short: "Filter", full: `Filter, deck ${letter}` },
    onChange: (v) => deck.setFilter(v),
  });
  fader($(".level div", root), {
    label: `Volume, deck ${letter}`,
    value: 0.85,
    onChange: (v) => deck.setFader(v),
  });
  const meter = $("canvas", root);
  return () => drawMeter(meter, deck.level());
});

const master = knob($("#master"), {
  label: { short: "Master", full: "Master volume" },
  min: 0,
  value: 0.8,
  onChange: (v) => engine.setMaster(v),
});

// Grabbing the crossfader during a transition takes over from it.
let onCrossfaderByHand = () => {};
let moving = false; // true while a transition, not a person, moves it
const crossfader = fader($("#crossfader"), {
  label: "Crossfader",
  horizontal: true,
  min: -1,
  max: 1,
  value: 0,
  format: (v) =>
    Math.abs(v) < 0.02 ? "Centre" : `${Math.round(Math.abs(v) * 100)}% towards ${v < 0 ? "A" : "B"}`,
  onChange: (v) => {
    engine.setCrossfader(v);
    if (!moving) onCrossfaderByHand();
  },
});

// ---------- transitions ----------

const mixer = new Mixer(engine, {
  say,
  moveCrossfader: (v) => {
    moving = true;
    crossfader.set(v);
    moving = false;
  },
});
onCrossfaderByHand = () => mixer.cancel();
const mixButton = $("#mix");
const styleButton = $("#mix-style");
const lengthButton = $("#mix-length");
const autoButton = $("#autopilot");
const recordButton = $("#record");
const LENGTHS = [16, 32, 64];

const next = (list, now) => list[(list.indexOf(now) + 1) % list.length];
button(mixButton, () => (mixer.active ? mixer.cancel() : mixer.start()));
button(styleButton, () => {
  mixer.style = next(Object.keys(STYLES), mixer.style);
  engine.changed();
});
button(lengthButton, () => {
  mixer.beats = next(LENGTHS, mixer.beats);
  engine.changed();
});
button(autoButton, () => {
  engine.resume();
  mixer.setAutopilot(!mixer.autopilot);
});
button(recordButton, () => (engine.recorder ? saveRecording() : engine.startRecording()));

let recordingSince = 0;

async function saveRecording() {
  const blob = await engine.stopRecording();
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  const stamp = new Date().toLocaleString("sv").slice(0, 16).replace(/[ :]/g, "-");
  link.download = `lumen-mix-${stamp}.${blob.type.includes("mp4") ? "m4a" : "webm"}`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
  say("Mix saved to your downloads");
}

function refreshMixer() {
  const to = mixer.active?.to ?? mixer.lead?.other;
  mixButton.textContent = mixer.active ? "Stop mix" : to ? `Mix into ${letterOf(to)}` : "Mix";
  styleButton.textContent = STYLES[mixer.style];
  lengthButton.textContent = `${mixer.beats} beats`;
  lengthButton.disabled = mixer.style === "echo";
  autoButton.classList.toggle("lit", mixer.autopilot);
  autoButton.setAttribute("aria-pressed", mixer.autopilot);
}
engine.onChange(refreshMixer);
refreshMixer();

function drawMixer(now) {
  mixButton.style.setProperty("--done", mixer.progress);
  if (engine.recorder) recordingSince ||= now;
  else recordingSince = 0;
  const text = recordingSince ? `Save ${clock((now - recordingSince) / 1000)}` : "Record";
  if (recordButton.textContent !== text) recordButton.textContent = text;
  recordButton.classList.toggle("recording", recordingSince > 0);
}

const dropButton = $("#drop");
function drop() {
  engine.drop();
  dropButton.classList.remove("hit");
  void dropButton.offsetWidth; // restart the flash
  dropButton.classList.add("hit");
}
button(dropButton, drop);

// ---------- the camera picture is an FX pad ----------

let pad = null;
register(cameraBox, {
  grab: (p) => {
    if (!camera.stream) return;
    const r = cameraBox.getBoundingClientRect();
    const deck = engine.decks[p.x < r.left + r.width / 2 ? 0 : 1];
    engine.matchEchoTo(deck);
    pad = { deck, x: p.x, y: p.y, width: r.width, height: r.height };
  },
  move: (p) => {
    if (!pad) return;
    const filter = clamp(((pad.y - p.y) / pad.height) * 1.8, -1, 1);
    const echo = clamp((Math.abs(p.x - pad.x) / pad.width) * 2.5 - 0.1, 0, 1);
    pad.deck.setPad(filter, echo);
    say(`Deck ${letterOf(pad.deck)}: filter ${Math.round(filter * 100)}, echo ${Math.round(echo * 100)}`);
  },
  release: () => {
    if (!pad) return;
    pad.deck.setPad(0, 0);
    pad = null;
    sayUntil = 0;
  },
});

// ---------- camera and hands ----------

const camera = new Camera(video, { onLost: showCameraOff });
const tracker = new HandTracker();
const status = $("#camera-status");
const picker = $("#camera-pick");
const startButton = $("#camera-start");
const cameraMessage = $("#camera-message");
let detectErrors = 0;

/** Spread the comfortable middle of the picture over the whole set of decks. */
function toScreen(x, y) {
  const r = stage.getBoundingClientRect();
  const top = Math.max(0, r.top);
  const bottom = Math.min(innerHeight, r.bottom);
  return {
    x: r.left + clamp((x - 0.1) / 0.8, 0, 1) * r.width,
    y: top + clamp((y - 0.08) / 0.72, 0, 1) * (bottom - top),
  };
}

const held = new Map(); // hand id -> control

const cursors = new HandCursors({
  onPinch: (hand) => {
    if (guide.open) return;
    hasPinched = true;
    const point = toScreen(hand.x, hand.y);
    const control = controlAt(point);
    if (control?.grab(`hand-${hand.id}`, point)) held.set(hand.id, control);
  },
  onMove: (hand) => held.get(hand.id)?.move(`hand-${hand.id}`, toScreen(hand.x, hand.y)),
  onRelease: (hand) => {
    held.get(hand.id)?.release(`hand-${hand.id}`);
    held.delete(hand.id);
  },
  onFist: () => !guide.open && drop(),
});

function setTracking(next) {
  tracking = next;
  status.textContent = {
    off: "",
    loading: "Loading hand tracking",
    on: "Camera on",
    failed: "Hand tracking didn't load. Check your connection, then turn the camera off and on.",
  }[next];
}

async function loadTracking() {
  setTracking("loading");
  try {
    await tracker.load();
    detectErrors = 0;
    if (camera.stream) setTracking("on");
  } catch (error) {
    console.error(error);
    if (camera.stream) setTracking("failed");
  }
}

function showCameraOff(message) {
  cursors.clear();
  setTracking("off");
  cameraBox.dataset.state = "off";
  cameraMessage.textContent = message;
}

async function startCamera(deviceId) {
  engine.resume();
  startButton.disabled = true;
  cameraMessage.textContent = "Choose Allow when your browser asks for the camera.";
  try {
    await camera.start(deviceId);
  } catch (error) {
    showCameraOff(error.message);
    return;
  } finally {
    startButton.disabled = false;
  }
  cameraBox.dataset.state = "on";
  // Tracking loads after the picture is up, so a slow download never hides it.
  if (tracking !== "on") loadTracking();
  const list = await camera.list().catch(() => []);
  picker.hidden = list.length < 2;
  picker.replaceChildren(
    ...list.map((d, i) => new Option(d.label || `Camera ${i + 1}`, d.deviceId)),
  );
  picker.value = camera.deviceId ?? "";
}

startButton.addEventListener("click", () => startCamera());
picker.addEventListener("change", () => startCamera(picker.value));
$("#camera-stop").addEventListener("click", () => {
  camera.stop();
  showCameraOff("The camera is off.");
});

function trackHands(now) {
  if (tracking !== "on") return;
  let hands;
  try {
    hands = tracker.detect(video, now);
    detectErrors = 0;
  } catch (error) {
    // One bad frame is fine. A run of them means the tracker needs reloading.
    if (++detectErrors < 20) return;
    console.error(error);
    cursors.clear();
    tracker.reset();
    loadTracking();
    return;
  }
  if (hands) cursors.update(hands, video.videoWidth / video.videoHeight, now);
  else cursors.expire(now);
}

const landmarkCanvas = $("#landmarks");
const cursorCanvas = $("#cursors");
let aimed = new Set();

function drawHands() {
  const inset = fit(landmarkCanvas);
  const { g } = fit(cursorCanvas);
  const aimedNow = new Set();
  // The video is cropped to fill its box, so crop the drawing the same way.
  const ratio = video.videoWidth / video.videoHeight || 16 / 9;
  const w = Math.max(inset.width, inset.height * ratio);
  const h = w / ratio;

  for (const hand of cursors.slots) {
    if (!hand) continue;
    const colour = handColour(hand.pinched);
    const onVideo = hand.landmarks.map((p) => ({
      x: (1 - p.x) * w - (w - inset.width) / 2,
      y: p.y * h - (h - inset.height) / 2,
    }));
    drawHand(inset.g, onVideo, colour, 2.5);

    const point = toScreen(hand.x, hand.y);
    const control = held.get(hand.id) ?? controlAt(point);
    if (control) aimedNow.add(control.el);
    g.globalAlpha = 0.25;
    drawHand(g, hand.landmarks.map((p) => toScreen(1 - p.x, p.y)), colour, 5);
    g.globalAlpha = 1;
    drawCursor(g, point, hand.pinched);
  }
  for (const el of aimed) if (!aimedNow.has(el)) el.classList.remove("aimed");
  for (const el of aimedNow) el.classList.add("aimed");
  aimed = aimedNow;
}

// ---------- keyboard ----------

const [deckA, deckB] = engine.decks;
const KEYS = {
  q: () => deckA.toggle(),
  w: () => deckA.pressCue(),
  e: () => sync(deckA),
  p: () => deckB.toggle(),
  o: () => deckB.pressCue(),
  i: () => sync(deckB),
  d: drop,
  m: () => (mixer.active ? mixer.cancel() : mixer.start()),
  ArrowLeft: () => crossfader.set(crossfader.value - 0.1),
  ArrowRight: () => crossfader.set(crossfader.value + 0.1),
  ArrowUp: () => master.set(master.value + 0.05),
  ArrowDown: () => master.set(master.value - 0.05),
};

window.addEventListener("keydown", (e) => {
  if (guide.open || e.ctrlKey || e.metaKey || e.altKey || e.target.matches("select, input")) return;
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  const action = KEYS[key];
  if (!action || (e.repeat && !key.startsWith("Arrow"))) return;
  e.preventDefault();
  engine.resume();
  action();
});
window.addEventListener("pointerdown", () => engine.resume());
$("#guide-open").addEventListener("click", () => guide.showModal());

// ---------- go ----------

const waves = engine.decks.map((_, i) => $(`#wave-${i}`));

function frame(now) {
  // Ask for the next frame first, so one error can't freeze the whole set.
  requestAnimationFrame(frame);
  trackHands(now);
  updateCoach(now);
  engine.decks.forEach((deck, i) => drawWave(waves[i], deck));
  for (const draw of [...drawDecks, ...drawChannels]) draw();
  drawMixer(now);
  drawHands();
}
requestAnimationFrame(frame);

const [first, second] = engine.library.tracks;
Promise.all([deckA.load(first), deckB.load(second)]).catch(loadFailed);
