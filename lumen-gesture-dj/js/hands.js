// Turns MediaPipe landmarks into up to two fingertip cursors that can pinch.

const VERSION = "1.4.0";
const CDN = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${VERSION}`;
const MODEL =
  "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task";

export class HandTracker {
  constructor() {
    this.landmarker = null;
    this.loading = null;
    this.lastTime = -1;
  }

  load() {
    this.loading ??= this.open().catch((error) => {
      this.loading = null; // let the next try start fresh
      throw error;
    });
    return this.loading;
  }

  reset() {
    this.landmarker = null;
    this.loading = null;
  }

  async open() {
    const { FilesetResolver, HandLandmarker } = await import(`${CDN}/vision_bundle.mjs`);
    const files = await FilesetResolver.forVisionTasks(`${CDN}/wasm`);
    const create = (delegate) =>
      HandLandmarker.createFromOptions(files, {
        baseOptions: { modelAssetPath: MODEL, delegate },
        runningMode: "VIDEO",
        numHands: 2,
        minHandDetectionConfidence: 0.6,
        minHandPresenceConfidence: 0.5,
        minTrackingConfidence: 0.5,
      });
    this.landmarker = await create("GPU").catch(() => create("CPU"));
  }

  /** A list of hands, or null when there is no new camera frame yet. */
  detect(video, now) {
    if (!this.landmarker || video.readyState < 2 || !video.videoWidth) return null;
    if (video.currentTime === this.lastTime) return null;
    this.lastTime = video.currentTime;
    return this.landmarker.detectForVideo(video, now).landmarks;
  }
}

// One Euro filter: steady when the hand is still, quick when it moves.
class Smooth {
  constructor(minCutoff = 1.6, beta = 6) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.value = null;
    this.speed = 0;
  }

  push(value, dt) {
    if (this.value == null) return (this.value = value);
    const alpha = (cutoff) => 1 / (1 + 1 / (2 * Math.PI * cutoff * dt));
    this.speed += ((value - this.value) / dt - this.speed) * alpha(1);
    this.value += (value - this.value) * alpha(this.minCutoff + this.beta * Math.abs(this.speed));
    return this.value;
  }
}

const PINCH_ON = 0.3;
const PINCH_OFF = 0.46;
const LOST_AFTER = 250; // ms a hand may vanish before it lets go
const FINGERS = [[8, 5], [12, 9], [16, 13], [20, 17]];

/**
 * Landmark x and y are fractions of the frame's width and height, so distances
 * are only true once x is scaled by the aspect ratio.
 */
export function readHand(landmarks, aspect) {
  const dist = (a, b) =>
    Math.hypot((landmarks[a].x - landmarks[b].x) * aspect, landmarks[a].y - landmarks[b].y);
  const palm = Math.max(dist(0, 9), dist(5, 17) * 1.2, 1e-6);
  const reach = FINGERS.map(([tip, knuckle]) => dist(tip, 0) / (dist(knuckle, 0) + 1e-6));
  const pinch = dist(4, 8) / palm;
  return {
    x: 1 - (landmarks[4].x + landmarks[8].x) / 2, // mirrored, like the picture
    y: (landmarks[4].y + landmarks[8].y) / 2,
    pinch,
    // Thumb tucked in as well, so a thumbs-up isn't a fist.
    fist: Math.max(...reach) < 1.2 && pinch < 0.7,
  };
}

/**
 * Follows hands by where they are, not by left/right labels, which swap about
 * when hands cross or the picture is mirrored.
 */
export class HandCursors {
  constructor({ onPinch, onMove, onRelease, onFist }) {
    this.on = { onPinch, onMove, onRelease, onFist };
    this.slots = [null, null];
    this.lastAt = 0;
  }

  update(hands, aspect, now) {
    const dt = Math.min(0.2, Math.max(0.008, (now - this.lastAt) / 1000));
    this.lastAt = now;
    const seen = hands.map((landmarks) => ({ landmarks, ...readHand(landmarks, aspect) }));

    for (const [id, hand] of this.match(seen)) {
      let slot = this.slots[id];
      if (!slot) {
        slot = { id, sx: new Smooth(), sy: new Smooth(), pinched: false, frames: 0, fistFrames: 0, fistReady: true };
        this.slots[id] = slot;
      }
      slot.x = slot.sx.push(hand.x, dt);
      slot.y = slot.sy.push(hand.y, dt);
      slot.landmarks = hand.landmarks;
      slot.seenAt = now;
      this.readGrip(slot, hand);
    }
    this.expire(now);
  }

  readGrip(slot, hand) {
    if (slot.pinched) {
      if (hand.pinch > PINCH_OFF) {
        slot.pinched = false;
        slot.frames = 0;
        this.on.onRelease(slot);
      } else {
        this.on.onMove(slot);
      }
      return;
    }
    // A fist also brings thumb and finger together, so it must not count as a pinch.
    slot.fistFrames = hand.fist ? slot.fistFrames + 1 : 0;
    if (hand.fist) {
      slot.frames = 0;
      if (slot.fistFrames === 4 && slot.fistReady) {
        slot.fistReady = false;
        this.on.onFist(slot);
      }
      return;
    }
    slot.fistReady = true;
    slot.frames = hand.pinch < PINCH_ON ? slot.frames + 1 : 0;
    if (slot.frames >= 2) {
      slot.pinched = true;
      this.on.onPinch(slot);
    }
  }

  expire(now) {
    this.slots.forEach((slot, id) => {
      if (!slot || now - slot.seenAt < LOST_AFTER) return;
      this.slots[id] = null;
      if (slot.pinched) this.on.onRelease(slot);
    });
  }

  clear() {
    this.expire(Infinity);
  }

  match(seen) {
    const free = new Set([0, 1]);
    const pairs = [];
    const options = [];
    seen.forEach((hand) => {
      this.slots.forEach((slot, id) => {
        if (slot) options.push({ hand, id, d: Math.hypot(hand.x - slot.x, hand.y - slot.y) });
      });
    });
    const placed = new Set();
    for (const { hand, id, d } of options.sort((a, b) => a.d - b.d)) {
      if (d > 0.4 || placed.has(hand) || !free.has(id)) continue;
      pairs.push([id, hand]);
      placed.add(hand);
      free.delete(id);
    }
    for (const hand of seen) {
      if (placed.has(hand)) continue;
      const id = [...free].find((i) => !this.slots[i]);
      if (id == null) continue;
      free.delete(id);
      pairs.push([id, hand]);
    }
    return pairs;
  }
}
