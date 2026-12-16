// The music collection. What's learned about each song is kept in the browser's
// own storage, so nothing has to be analysed or split twice.

import { RECORDS, buildRecord } from "./tracks.js";

const AUDIO = /\.(mp3|m4a|aac|wav|flac|ogg|opus|aif|aiff)$/i;
const TOO_BIG = 200e6;

// ---------- storage ----------

const wait = (request) =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

class Store {
  constructor() {
    const request = indexedDB.open("lumen", 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore("tracks", { keyPath: "id" });
      db.createObjectStore("stems");
      db.createObjectStore("folders", { autoIncrement: true });
    };
    this.db = wait(request);
    this.db.catch(() => {}); // each use reports its own failure
  }

  async use(name, mode, action) {
    const db = await this.db;
    const tx = db.transaction(name, mode);
    const done = new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
    const result = await wait(action(tx.objectStore(name)));
    await done;
    return result;
  }

  all = (name) => this.use(name, "readonly", (s) => s.getAll());
  get = (name, key) => this.use(name, "readonly", (s) => s.get(key));
  put = (name, value, key) => this.use(name, "readwrite", (s) => s.put(value, key));
  delete = (name, key) => this.use(name, "readwrite", (s) => s.delete(key));
}

// ---------- matching ----------

/** How well two Camelot keys blend: 2 same or related, 0 clash, 1 unknown. */
export function keyMatch(a, b) {
  if (!a || !b) return 1;
  const [na, nb] = [parseInt(a), parseInt(b)];
  const apart = Math.min((na - nb + 12) % 12, (nb - na + 12) % 12);
  const sameLetter = a.at(-1) === b.at(-1);
  return apart === 0 || (apart === 1 && sameLetter) ? 2 : 0;
}

/** The tempo change that lines `bpm` up with `target`, allowing half and double. */
export function tempoRatio(bpm, target, range) {
  const options = [1, 2, 0.5].map((m) => (target * m) / bpm);
  return options.find((r) => Math.abs(r - 1) <= range + 1e-6) ?? null;
}

// ---------- library ----------

function nameFrom(file) {
  const plain = file.name.replace(/\.[^.]+$/, "").replace(/_+/g, " ").trim();
  const [artist, ...title] = plain.split(" - ");
  return title.length ? { artist, name: title.join(" - ") } : { artist: "", name: plain };
}

export class Library {
  constructor(ctx, onChange) {
    this.ctx = ctx;
    this.onChange = onChange;
    this.store = new Store();
    this.locked = false; // folders need a click to open again after a restart
    this.jobs = new Map();
    this.nextJob = 0;
    this.reading = Promise.resolve();
    this.waiting = 0;
    this.worker = new Worker(new URL("./analysis-worker.js", import.meta.url), {
      type: "module",
    });
    this.worker.onmessage = ({ data }) => {
      const job = this.jobs.get(data.id);
      this.jobs.delete(data.id);
      if (data.error) job.reject(new Error(data.error));
      else job.resolve(data);
    };
    this.tracks = RECORDS.map((rec) => ({
      id: `built-in:${rec.name}`,
      name: rec.name,
      artist: "LUMEN",
      bpm: rec.bpm,
      key: rec.key,
      offset: 0,
      gain: 1,
      ready: true,
      hasStems: true,
      record: rec,
    }));
    this.restored = this.restore().catch((error) => {
      console.warn("Your saved library couldn't be opened.", error);
    });
  }

  async restore() {
    const saved = await this.store.all("tracks");
    this.tracks.push(...saved);
    await this.checkFolders();
    this.onChange();
    // Finish anything that was still being read when the page was closed.
    for (const track of saved) if (!track.ready && !track.problem) this.queue(track);
  }

  async checkFolders() {
    const handle = this.tracks.find((t) => t.handle)?.handle;
    this.locked = Boolean(handle) && (await handle.queryPermission()) !== "granted";
  }

  /** Must run inside a real click. */
  async reconnect() {
    for (const folder of await this.store.all("folders")) await folder.requestPermission();
    await this.checkFolders();
    this.onChange();
    for (const track of this.tracks) if (!track.ready && !track.problem) this.queue(track);
  }

  find(id) {
    return this.tracks.find((t) => t.id === id);
  }

  // ---------- adding music ----------

  async addFolder() {
    const folder = await showDirectoryPicker({ id: "lumen-music", mode: "read" });
    const known = await this.store.all("folders").catch(() => []);
    const same = await Promise.all(known.map((k) => k.isSameEntry(folder)));
    if (!same.includes(true)) await this.store.put("folders", folder).catch(console.warn);
    navigator.storage?.persist?.();
    let added = 0;
    const walk = async (dir) => {
      for await (const entry of dir.values()) {
        if (entry.kind === "directory") await walk(entry);
        else if (AUDIO.test(entry.name)) {
          if (this.add(await entry.getFile(), { handle: entry })) added++;
        }
      }
    };
    await walk(folder);
    return added;
  }

  /** Loose files are copied into browser storage; a folder's are only pointed to. */
  addFiles(files) {
    return [...files]
      .filter((f) => AUDIO.test(f.name) || f.type.startsWith("audio/"))
      .map((file) => {
        const id = this.idOf(file);
        this.add(file, { blob: file });
        return this.find(id);
      });
  }

  idOf(file) {
    return `${file.name}|${file.size}|${file.lastModified}`;
  }

  add(file, source) {
    const id = this.idOf(file);
    if (this.find(id)) return null;
    const track = { id, ...nameFrom(file), ...source, ready: false, hasStems: false };
    if (file.size > TOO_BIG) track.problem = "Too long";
    this.tracks.push(track);
    this.save(track);
    if (!track.problem) this.queue(track);
    this.onChange();
    return track;
  }

  save(track) {
    if (track.record) return Promise.resolve();
    return this.store.put("tracks", track).catch((error) => console.warn("Not saved", error));
  }

  async remove(track) {
    this.tracks = this.tracks.filter((t) => t !== track);
    this.onChange();
    await this.store.delete("tracks", track.id);
    await this.store.delete("stems", track.id);
  }

  // ---------- reading ----------

  /** One song at a time in the background, so a big folder can't swamp the decks. */
  queue(track) {
    this.waiting++;
    this.reading = this.reading.then(async () => {
      if (!track.ready && this.tracks.includes(track) && !this.locked) {
        await this.open(track).catch(() => {});
      }
      this.waiting--;
      this.onChange();
    });
  }

  inspect(left, right, full) {
    return new Promise((resolve, reject) => {
      const id = ++this.nextJob;
      this.jobs.set(id, { resolve, reject });
      this.worker.postMessage(
        { id, left, right, sampleRate: this.ctx.sampleRate, full },
        [left.buffer, right.buffer],
      );
    });
  }

  async decode(track) {
    const file = track.handle ? await track.handle.getFile() : track.blob;
    const audio = await this.ctx.decodeAudioData(await file.arrayBuffer());
    const left = audio.getChannelData(0).slice();
    const right = audio.numberOfChannels > 1 ? audio.getChannelData(1).slice() : left.slice();
    return { left, right };
  }

  /** Samples and waveform, ready for a deck. Fills in the facts the first time. */
  async open(track) {
    let left;
    let right;
    let stems = null;
    try {
      if (track.record) ({ left, right, stems } = await buildRecord(track.record, this.ctx.sampleRate));
      else ({ left, right } = await this.decode(track));
    } catch (error) {
      if (error?.name === "EncodingError") {
        track.problem = "Can't play";
        this.save(track);
        this.onChange();
      }
      throw error;
    }
    const result = await this.inspect(left, right, !track.ready);
    if (result.facts) {
      Object.assign(track, result.facts, { ready: true });
      this.save(track);
      this.onChange();
    }
    if (!track.record && track.hasStems) {
      stems = await this.store.get("stems", track.id).catch(() => null);
      if (!stems) track.hasStems = false;
    }
    return { left: result.left, right: result.right, wave: result.wave, stems };
  }

  async keepStems(track, stems) {
    track.hasStems = true;
    try {
      await this.store.put("stems", stems, track.id);
      await this.save(track);
    } catch (error) {
      // Out of space: the stems still work on the deck until the page closes.
      console.warn("Stems not saved", error);
      track.hasStems = false;
    }
    this.onChange();
  }

  // ---------- choosing ----------

  /** Tracks in order, best mix first when another track is playing. */
  list({ search = "", sort = "match", against = null, range = 0.2 }) {
    const words = search.toLowerCase().split(/\s+/).filter(Boolean);
    const rows = this.tracks
      .filter((t) => {
        const text = `${t.artist} ${t.name}`.toLowerCase();
        return words.every((w) => text.includes(w));
      })
      .map((track) => ({ track, ...this.compare(track, against, range) }));
    const byName = (a, b) => a.track.name.localeCompare(b.track.name);
    const orders = {
      match: (a, b) => b.score - a.score || byName(a, b),
      name: byName,
      bpm: (a, b) => (a.track.bpm ?? 999) - (b.track.bpm ?? 999) || byName(a, b),
    };
    return rows.sort(orders[against || sort !== "match" ? sort : "name"]);
  }

  compare(track, against, range) {
    if (!against || !track.ready || track.id === against.id) return { score: -1, good: false };
    const ratio = tempoRatio(track.bpm, against.bpm, range);
    const key = keyMatch(track.key, against.key);
    const tempo = ratio ? 1 - Math.abs(ratio - 1) / range : -1;
    return { score: tempo * 2 + key, good: key === 2 && tempo > 0.5 };
  }
}
