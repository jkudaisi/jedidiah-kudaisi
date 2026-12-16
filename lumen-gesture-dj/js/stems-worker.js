// Splits a song into vocals, drums and bass with HTDemucs, on this computer.
// "Other" is whatever is left of the song, so all four together are the song.

const ORT = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/";
const MODEL =
  "https://huggingface.co/Ghilda/htdemucs-onnx/resolve/850cd89461d0817276337061c29e6abceb86d75f/htdemucs.onnx";
const CACHE = "lumen-models";

// Fixed by the model: 7.8 s of 44.1 kHz stereo at a time.
const LENGTH = 343980;
const SIZE = 4096;
const HOP = 1024;
const BINS = 2048;
const FRAMES = 336;
const EDGE = 1536;
const OVERLAP = 0.25;
const SOURCES = { drums: 0, bass: 1, vocals: 3 };

// ---------- Fourier transform ----------

const reversed = new Uint16Array(SIZE);
for (let i = 0; i < SIZE; i++) {
  let r = 0;
  for (let b = 1, n = i; b < SIZE; b <<= 1, n >>= 1) r = (r << 1) | (n & 1);
  reversed[i] = r;
}
const cos = new Float64Array(SIZE / 2);
const sin = new Float64Array(SIZE / 2);
const hann = new Float64Array(SIZE);
for (let i = 0; i < SIZE; i++) {
  hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / SIZE);
  if (i < SIZE / 2) {
    cos[i] = Math.cos((2 * Math.PI * i) / SIZE);
    sin[i] = -Math.sin((2 * Math.PI * i) / SIZE);
  }
}

/** In place. Swap re and im to run it backwards. */
function fft(re, im) {
  for (let i = 0; i < SIZE; i++) {
    const j = reversed[i];
    if (j > i) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let half = 1; half < SIZE; half <<= 1) {
    const step = SIZE / (2 * half);
    for (let i = 0; i < SIZE; i += 2 * half) {
      for (let j = 0, k = 0; j < half; j++, k += step) {
        const a = i + j;
        const b = a + half;
        const xr = re[b] * cos[k] - im[b] * sin[k];
        const xi = re[b] * sin[k] + im[b] * cos[k];
        re[b] = re[a] - xr;
        im[b] = im[a] - xi;
        re[a] += xr;
        im[a] += xi;
      }
    }
  }
}

const re = new Float64Array(SIZE);
const im = new Float64Array(SIZE);
const ROOT = Math.sqrt(SIZE);

/** Stereo spectrogram laid out as the model wants: L.re, L.im, R.re, R.im. */
function analyse(wave) {
  const out = new Float32Array(4 * BINS * FRAMES);
  const plane = BINS * FRAMES;
  const reflect = (i) => (i < 0 ? -i : i >= LENGTH ? 2 * (LENGTH - 1) - i : i);
  for (let f = 0; f < FRAMES; f++) {
    const start = f * HOP - EDGE;
    for (let i = 0; i < SIZE; i++) {
      const t = reflect(start + i);
      re[i] = wave[t] * hann[i];
      im[i] = wave[LENGTH + t] * hann[i];
    }
    // Left and right share one transform and are pulled apart by symmetry.
    fft(re, im);
    for (let k = 0; k < BINS; k++) {
      const m = (SIZE - k) % SIZE;
      const at = k * FRAMES + f;
      const half = 0.5 / ROOT;
      out[at] = (re[k] + re[m]) * half;
      out[plane + at] = (im[k] - im[m]) * half;
      out[2 * plane + at] = (im[k] + im[m]) * half;
      out[3 * plane + at] = (re[m] - re[k]) * half;
    }
  }
  return out;
}

const windowSum = new Float64Array(LENGTH);
for (let f = -2; f < FRAMES + 2; f++) {
  for (let i = 0; i < SIZE; i++) {
    const t = f * HOP - EDGE + i;
    if (t >= 0 && t < LENGTH) windowSum[t] += hann[i] * hann[i];
  }
}

/** Adds one source's spectrogram, turned back into sound, onto left and right. */
function addSound(spec, base, left, right) {
  const plane = BINS * FRAMES;
  for (let f = 0; f < FRAMES; f++) {
    for (let k = 0; k < BINS; k++) {
      const at = base + k * FRAMES + f;
      const lr = spec[at];
      const li = k ? spec[at + plane] : 0;
      const rr = spec[at + 2 * plane];
      const ri = k ? spec[at + 3 * plane] : 0;
      re[k] = lr - ri;
      im[k] = li + rr;
      if (k) {
        re[SIZE - k] = lr + ri;
        im[SIZE - k] = rr - li;
      }
    }
    re[BINS] = im[BINS] = 0;
    fft(im, re);
    const start = f * HOP - EDGE;
    for (let i = 0; i < SIZE; i++) {
      const t = start + i;
      if (t < 0 || t >= LENGTH) continue;
      const w = hann[i] / (ROOT * windowSum[t]);
      left[t] += re[i] * w;
      right[t] += im[i] * w;
    }
  }
}

// ---------- model ----------

async function fetchModel(report) {
  const cache = await caches.open(CACHE).catch(() => null);
  const stored = await cache?.match(MODEL);
  if (stored) return new Uint8Array(await stored.arrayBuffer());

  const response = await fetch(MODEL);
  if (!response.ok) throw new Error(`Model download failed (${response.status})`);
  const total = Number(response.headers.get("content-length")) || 174266088;
  const parts = [];
  let got = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    got += value.length;
    report(got / total);
  }
  const bytes = new Uint8Array(got);
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.length;
  }
  // Without room to keep it the model still works, it just downloads again next time.
  await cache?.put(MODEL, new Response(bytes)).catch(() => {});
  return bytes;
}

let ort = null;
let session = null;
let device = "";

async function open(report) {
  if (session) return;
  ort ??= await import(`${ORT}ort.webgpu.bundle.min.mjs`);
  ort.env.wasm.wasmPaths = ORT;
  ort.env.logLevel = "error";
  const bytes = await fetchModel((share) => report("download", share));
  report("prepare", 0);
  const create = (provider) =>
    ort.InferenceSession.create(bytes, {
      executionProviders: [provider],
      graphOptimizationLevel: "basic",
    });
  const adapter = await self.navigator.gpu?.requestAdapter({
    powerPreference: "high-performance",
  });
  if (adapter) {
    ort.env.webgpu.powerPreference = "high-performance";
    try {
      session = await create("webgpu");
      device = "gpu";
      return;
    } catch (error) {
      console.warn("No graphics card for stems, using the processor instead.", error);
    }
  }
  session = await create("wasm");
  device = "cpu";
}

// ---------- splitting ----------

async function split(id, left, right) {
  const report = (stage, share) => postMessage({ id, type: "progress", stage, share, device });
  await open(report);

  const total = left.length;
  const stride = Math.floor(LENGTH * (1 - OVERLAP));
  const fade = LENGTH - stride;
  const pieces = Math.max(1, Math.ceil((total - fade) / stride));
  const names = Object.keys(SOURCES);
  const stems = Object.fromEntries(
    names.map((name) => [name, [new Int16Array(total), new Int16Array(total)]]),
  );
  // The end of each piece waits here to be blended into the start of the next.
  const carry = names.map(() => [new Float32Array(fade), new Float32Array(fade)]);
  report("split", 0);

  for (let n = 0; n < pieces; n++) {
    const start = n * stride;
    const wave = new Float32Array(2 * LENGTH);
    wave.set(left.subarray(start, start + LENGTH), 0);
    wave.set(right.subarray(start, start + LENGTH), LENGTH);

    const inputs = {
      mix: new ort.Tensor("float32", wave, [1, 2, LENGTH]),
      mag: new ort.Tensor("float32", analyse(wave), [1, 4, BINS, FRAMES]),
    };
    const out = await session.run(inputs);
    const freq = out.freq.data;
    const time = out.time.data;
    const last = n === pieces - 1;

    names.forEach((name, s) => {
      const source = SOURCES[name];
      const at = source * 2 * LENGTH;
      const sound = [time.slice(at, at + LENGTH), time.slice(at + LENGTH, at + 2 * LENGTH)];
      addSound(freq, source * 4 * BINS * FRAMES, sound[0], sound[1]);
      sound.forEach((data, ch) => {
        const target = stems[name][ch];
        const tail = carry[s][ch];
        if (n > 0) {
          for (let i = 0; i < fade; i++) data[i] = tail[i] + data[i] * (i / fade);
        }
        const end = Math.min(last ? LENGTH : stride, total - start);
        for (let i = 0; i < end; i++) {
          target[start + i] = Math.max(-1, Math.min(1, data[i])) * 32767;
        }
        if (!last) {
          for (let i = 0; i < fade; i++) tail[i] = data[stride + i] * (1 - i / fade);
        }
      });
    });
    for (const tensor of [...Object.values(inputs), ...Object.values(out)]) tensor.dispose();
    report("split", (n + 1) / pieces);
  }
  const buffers = names.flatMap((name) => stems[name].map((c) => c.buffer));
  postMessage({ id, type: "done", stems }, buffers);
}

let queue = Promise.resolve();
onmessage = ({ data: { id, left, right } }) => {
  queue = queue.then(() =>
    split(id, left, right).catch((error) => {
      console.error(error);
      session = null; // a lost graphics device needs a fresh start
      postMessage({ id, type: "failed", message: String(error?.message ?? error) });
    }),
  );
};
