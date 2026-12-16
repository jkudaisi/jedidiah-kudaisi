// The track list that slides over a deck. Works by mouse, touch, keyboard or pinch.

import { register, button } from "./controls.js";
import { PITCH_RANGE } from "./engine.js";

const SORTS = { match: "Best match", name: "Title", bpm: "Tempo" };
const DRAG = 12; // px before a press on the list becomes a scroll

const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

export function buildCrate(root, deck, { onPick, say }) {
  const { engine } = deck;
  const { library } = engine;
  const letter = "AB"[deck.index];
  const crate = document.createElement("div");
  crate.className = "crate";
  crate.innerHTML = `
    <div class="crate-head">
      <input type="search" placeholder="Search tracks" aria-label="Search tracks" />
      <button class="sort" type="button"></button>
      <button class="close" type="button" aria-label="Back to deck ${letter}">Back</button>
    </div>
    <button class="reconnect primary" type="button" hidden>Open your music folder again</button>
    <div class="rows" role="list" aria-label="Tracks for deck ${letter}"></div>
    <p class="crate-note" role="status"></p>
    <div class="crate-foot">
      <button class="add-folder" type="button">Add folder</button>
      <button class="add-files" type="button">Add files</button>
      <button class="half" type="button" aria-label="Halve this track's tempo">BPM ÷2</button>
      <button class="double" type="button" aria-label="Double this track's tempo">BPM ×2</button>
      <button class="one" type="button" aria-label="Mark the current spot as the first beat of a bar">Beat 1 is here</button>
    </div>
    <input class="picker" type="file" accept="audio/*" multiple hidden />`;
  root.append(crate);
  const $ = (s) => crate.querySelector(s);
  const rows = $(".rows");
  const search = $("input[type=search]");
  const note = $(".crate-note");
  let sort = "match";
  let shown = [];

  function row({ track, good }, against) {
    const el = document.createElement("button");
    el.type = "button";
    el.className = "row";
    el.disabled = Boolean(track.problem) || (!track.ready && library.locked);
    el.classList.toggle("good", good);
    const title = document.createElement("b");
    title.textContent = track.name;
    const about = document.createElement("small");
    about.textContent = [
      track.artist,
      track.duration && clock(track.duration),
      track.hasStems && "stems",
      good && `mixes well with ${against.name}`,
    ].filter(Boolean).join(", ");
    const bpm = document.createElement("span");
    bpm.textContent = track.problem ?? (track.ready ? Math.round(track.bpm * 10) / 10 : "…");
    const key = document.createElement("span");
    key.textContent = track.ready ? track.key : "";
    el.append(title, about, bpm, key);
    el.addEventListener("click", (e) => e.detail === 0 && choose(track));
    el.addEventListener("contextmenu", (e) => {
      if (track.record) return;
      e.preventDefault();
      if (confirm(`Take "${track.name}" out of LUMEN? The file itself isn't touched.`)) {
        library.remove(track);
      }
    });
    return el;
  }

  function choose(track) {
    show(false);
    onPick(track);
  }

  function refresh() {
    if (!root.classList.contains("browsing")) return;
    const { other } = deck;
    const against = other.track ? { ...other.track, bpm: other.bpm } : null;
    shown = library.list({ search: search.value, sort, against, range: PITCH_RANGE });
    const at = rows.scrollTop;
    rows.replaceChildren(...shown.map((entry) => row(entry, against)));
    rows.scrollTop = at;
    $(".sort").textContent = SORTS[sort];
    $(".reconnect").hidden = !library.locked;
    for (const s of [".half", ".double", ".one"]) $(s).disabled = !deck.track || Boolean(deck.track.record);
    note.textContent = library.waiting
      ? `Working out tempo and key for ${library.waiting} more ${library.waiting === 1 ? "track" : "tracks"}`
      : shown.length ? "" : "No tracks match.";
    note.hidden = !note.textContent;
  }

  function show(on) {
    root.classList.toggle("browsing", on);
    if (on) {
      rows.scrollTop = 0;
      refresh();
    }
  }

  // Press a row to load it, or drag the list to scroll it.
  let press = null;
  register(rows, {
    overButtons: true,
    grab: (p) => {
      const el = document.elementsFromPoint(p.x, p.y).find((e) => e.matches?.(".row"));
      const entry = shown[[...rows.children].indexOf(el)];
      press = { y: p.y, top: rows.scrollTop, moved: false, entry, el };
    },
    move: (p) => {
      if (!press.moved && Math.abs(p.y - press.y) < DRAG) return;
      press.moved = true;
      rows.scrollTop = press.top + press.y - p.y;
    },
    release: () => {
      const { moved, entry, el } = press;
      press = null;
      if (!moved && entry && !el.disabled) choose(entry.track);
    },
  });

  button($(".close"), () => show(false));
  button($(".sort"), () => {
    const names = Object.keys(SORTS);
    sort = names[(names.indexOf(sort) + 1) % names.length];
    rows.scrollTop = 0;
    refresh();
  });
  search.addEventListener("input", refresh);

  const correct = (change) => {
    change(deck.track);
    library.save(deck.track);
    deck.regrid();
  };
  const scaleTempo = (by) => () =>
    correct((t) => {
      t.bpm *= by;
      t.offset %= 240 / t.bpm;
    });
  button($(".half"), scaleTempo(0.5));
  button($(".double"), scaleTempo(2));
  button($(".one"), () => {
    correct((t) => (t.offset = deck.position % (240 / t.bpm)));
    say(`Deck ${letter}: bars now start here`);
  });

  // Browsers only open these from a real click, so they aren't pinch targets.
  const picker = $(".picker");
  $(".add-files").addEventListener("click", () => picker.click());
  picker.addEventListener("change", () => {
    library.addFiles(picker.files);
    picker.value = "";
  });
  const folder = $(".add-folder");
  folder.hidden = !("showDirectoryPicker" in window);
  folder.addEventListener("click", async () => {
    try {
      const added = await library.addFolder();
      say(added ? `Added ${added} ${added === 1 ? "track" : "tracks"}` : "No new music in that folder");
    } catch (error) {
      if (error.name === "AbortError") return; // the picker was closed
      console.error(error);
      say("That folder couldn't be opened");
    }
  });
  $(".reconnect").addEventListener("click", () => library.reconnect().catch(console.error));

  engine.onChange(refresh);
  return { show };
}
