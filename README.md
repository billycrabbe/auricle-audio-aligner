# Audio Aligner (LUNA Add On)

![Audio Aligner](screenshot.png)

Free auricle audio Add On for UA LUNA. Lines up tracks recorded at the same time to one
reference track, to the sample, and fixes flipped polarity, as one undo step:
drum mics to the snare top, or bass and guitar amp/cab mics to their DI.

With drums in the session it suggests the drum tracks and picks the snare top (then a mono
overhead). With no drums it suggests DI and amp/cab tracks and picks the DI. Any track can be
added with "Show all tracks", and any track can be the reference.

## How it works

1. **Read the real audio.** For every chosen track it asks LUNA for the clip's recorded
   file (`luna.gui.serveMediaFile`) and reads only the seconds it needs, by byte range.
   LUNA's transient markers are not used: they are not sample-accurate.
2. **Find the loud bits.** It picks the three loudest 4-second stretches of the reference
   that every chosen track covers.
3. **Measure.** Each track is cross-correlated with the reference in each stretch
   (GCC-PHAT with beta 0.75, 30 Hz-18 kHz, +/-50 ms). The peak's lag is the offset; its sign,
   checked against plain correlation, is the polarity.
4. **Confidence** is how well the three stretches agree: high (within 2 samples at 48 kHz),
   medium (within 12), low (more: check by ear; not aligned by default).
5. **Apply** (one LUNA undo step, "Align tracks"), per clip on the track's active playlist:
   - `slip` the audio inside the clip when the file has audio to spare,
   - otherwise `move` the clip (pushing a clip that starts at the top of its file later),
   - otherwise, for a whole-file clip at zero that must come earlier, trim the last
     fraction of a millisecond and slip.
   Polarity uses the track's `input_trim_invert_mono` (or left/right) control.
6. **Before / After** rides LUNA's undo and redo, only while the alignment is the newest edit.

Room mics (names with room, amb, far, rear, front high/low, stereo front/rear, hall, trash)
are measured but left late by default.

Offsets are shown at the file's sample rate. LUNA nudges at the engine rate, so on a 44.1 kHz
engine with 48 kHz files the move is rounded to the nearest engine sample (under 12 µs).

## Files

- `dsp.js`: WAV reading, FFT, measuring. No DOM, no LUNA.
- `logic.js`: session side: which tracks, where their audio is, analyse, apply.
- `main.js`, `index.html`: the window.
- `tests/aligner.test.js`: synthetic kit against `Luna.MockEngine`: `npm test`.

## Develop

```sh
npm install
npm test
npx ua-builder install   # symlinks into LUNA's Add Ons folder: Add Ons > Windows
```

UA Universe's card shows `icon.png` (the manifest's `icon`, made by `design/make_icon.py`); `screenshot.png` is made by `design/make_thumbnail.py`. Both use the auricle brand kit in the auricle-release repo.
