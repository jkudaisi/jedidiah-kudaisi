# LUMEN

A DJ setup you play with your fingers in front of a webcam. Mix your own tracks
on two decks, split them into stems, and record the result.

There is no build step. Serve the folder over `https` or `localhost` (cameras
don't work from `file://`):

```
npx serve .
```

| File | What it does |
| --- | --- |
| `js/main.js` | Puts the page together: decks, mixer, camera, keyboard |
| `js/hands.js` | MediaPipe hand tracking, fingertip cursors, pinch and fist |
| `js/controls.js` | Buttons, knobs and faders, shared by hands, mouse and touch |
| `js/camera.js` | Starting the webcam and explaining what went wrong |
| `js/library.js` | Your tracks: adding, storing, sorting by what mixes well |
| `js/crate.js` | The track list on each deck |
| `js/engine.js` | Decks, stems, EQ, filter, echo, crossfader, recording |
| `js/transition.js` | Bass swap, stem swap, echo out, auto mix |
| `js/deck-worklet.js` | Sample playback: scratching, loops, beat sync, key lock |
| `js/stems-worker.js` | Splits songs with HTDemucs on the graphics card |
| `js/tracks.js` | The four built-in tracks, synthesised in the browser |
| `js/analysis.js`, `js/analysis-worker.js` | Waveform, tempo, first beat, key, loudness |
| `js/views.js` | Drawing: records, waveforms, meters, hands |

The hand-tracking library and ONNX Runtime load from jsDelivr, the hand model
from Google Storage, and the stem model (174 MB, kept after the first time) from
Hugging Face. It is Meta's HTDemucs, MIT licensed, exported by
[Ghilda](https://huggingface.co/Ghilda/htdemucs-onnx). Video and audio stay in the
browser. The content security policy in `index.html`
also blocks MediaPipe's usage logging.
