// auricle Drum Aligner: the session side. No DOM here, so the tests can run it against
// Luna.MockEngine. main.js draws what these functions return.
//
// The flow:
//   analyse()  reads the same few seconds of every chosen track's recorded file (the real samples,
//              not LUNA's transient markers) and measures each against the reference with AlignDSP.
//   apply()    moves each track's audio by its offset, and flips polarity where asked, as ONE
//              undo step, so Cmd+Z puts the whole kit back.
//
// Reading audio is passed in (`reader`), so the page reads through LUNA (luna.gui.serveMediaFile)
// and the tests read from memory.

(function () {
  'use strict';

  const DRUM_RE = /\b(kick|kik|bd|bass ?drum|snare|snr|sn|tom|toms|floor|ft|oh|ohl|ohr|overheads?|o\/?h|hi-?hat|hh|hat|ride|crash|cym|cymbals?|china|splash|room|rooms|amb|ambience|drums?|kit|perc|front|rear|trash)\b/i;
  const ROOM_RE = /\b(room|rooms|amb|ambience|far|rear|front (high|low)|stereo (front|rear)|hall|trash)\b/i;
  const OH_RE = /\b(oh|ohl|ohr|overheads?|o\/h)\b/i;

  // Measuring setup.
  const WINDOW_SECONDS = 4; // length of each stretch measured
  const WINDOWS = 3; // separate stretches, to check the answer holds across the song
  const MAX_LAG_SECONDS = 0.05; // +/- 50 ms: close mics, overheads and most rooms
  const BLOCK_SECONDS = 0.1;

  /** A name without the `_1` LUNA adds to recorded track names, for matching. */
  const plainName = (name) => String(name ?? '').replace(/_\d+$/, '').replace(/_/g, ' ');

  const isDrumName = (name) => DRUM_RE.test(plainName(name));
  const isRoomName = (name) => ROOM_RE.test(plainName(name));

  /** The default reference: a mono overhead if there is one, else the first overhead, else the first drum track. */
  function pickReference(tracks) {
    const names = tracks.map((t) => plainName(t.name.value));
    let i = names.findIndex((n) => OH_RE.test(n) && /mono|center|centre/i.test(n));
    if (i < 0) i = names.findIndex((n) => OH_RE.test(n));
    if (i < 0) i = names.findIndex((n) => isDrumName(n));
    return i < 0 ? undefined : tracks[i].id;
  }

  /** Audio tracks only: MIDI and instrument tracks have no recorded file. */
  function audioTracks(session) {
    return session.visibleTracks.filter((t) => {
      const type = t.trackType?.value;
      return type === undefined || /audio/i.test(String(type));
    });
  }

  /** Rows for the track picker: every audio track, drum ones marked, and the default reference. */
  function trackChoices(session) {
    const tracks = audioTracks(session);
    return {
      referenceId: pickReference(tracks.filter((t) => isDrumName(t.name.value))),
      tracks: tracks.map((t) => ({ id: t.id, name: t.name.value ?? t.id, drum: isDrumName(t.name.value), room: isRoomName(t.name.value) })),
    };
  }

  // ---------- Where each track's audio is ----------

  /** The playing audio clips on a track's active playlist, with their span in seconds and their file. */
  async function trackClips(session, track) {
    const pl = session.playlistFor(track);
    if (!pl) return [];
    await pl.clips.load();
    const tl = session.musical.timeline;
    const out = [];
    for (const clip of pl.clips.items) {
      if (clip.start.value === undefined || clip.stop.value === undefined) continue;
      if (clip.muted?.value === true) continue;
      const source = session.sources.byId(clip.sourceUid.value);
      if (!source) continue;
      out.push({ clip, source, startSec: tl.seconds(clip.start.value), stopSec: tl.seconds(clip.stop.value), path: session.sourcePath(source) });
    }
    return out.sort((a, b) => a.startSec - b.startSec);
  }

  const clipCovering = (clips, from, to) => clips.find((c) => c.startSec <= from && c.stopSec >= to);

  /** The position in the file, in ns, that plays at `sec` on the timeline in this clip (warps included). */
  async function sourceNsAt(session, c, sec) {
    const tl = session.musical.timeline;
    const tick = Math.round(tl.tickAtSeconds(sec));
    const { sourceStartNs } = await c.clip.sourceRangeAt(tick, Math.max(tick + 1, c.clip.stop.value));
    return sourceStartNs;
  }

  /** Read `frames` of a clip's audio from timeline time `fromSec`, at the file's own rate. */
  async function readTimeline(session, reader, c, fromSec, frames) {
    const header = await reader.header(c.path);
    const ns = await sourceNsAt(session, c, fromSec);
    const startFrame = Math.round((ns * header.sampleRate) / 1e9);
    return { samples: await reader.read(c.path, startFrame, frames), sampleRate: header.sampleRate };
  }

  // ---------- Analysis ----------

  /**
   * Measure every track in `trackIds` against `referenceId`.
   * `reader` is `{ header(path) -> { sampleRate }, read(path, startFrame, frames) -> Float32Array }`
   * (frames outside the file come back as silence).
   * `onProgress(trackId, state)` reports 'reading' and 'done' per track.
   * Resolves to `{ windows, sampleRate, results }`, one result per track:
   *   { trackId, name, lag (samples at the file rate, > 0 = late), ms, polarity (1, -1, 0 unsure),
   *     confidence ('high' | 'medium' | 'low'), spread (samples between windows), error? }
   */
  async function analyse(session, { referenceId, trackIds, reader, onProgress = () => {} }) {
    await session.loadSources();
    const ref = session.tracks.byId(referenceId);
    if (!ref) throw new Error('Pick a reference track.');
    const refClips = await trackClips(session, ref);
    if (!refClips.length) throw new Error(`${ref.name.value} has no audio to measure against.`);

    const others = trackIds.filter((id) => id !== referenceId).map((id) => session.tracks.byId(id)).filter(Boolean);
    const clipsOf = new Map();
    for (const t of others) clipsOf.set(t.id, await trackClips(session, t));

    // 1. Where to measure: the loudest stretches of the reference that every track covers.
    const sr = (await reader.header(refClips[0].path)).sampleRate;
    const maxLag = Math.round(MAX_LAG_SECONDS * sr);
    const winFrames = Math.round(WINDOW_SECONDS * sr);
    const blockFrames = Math.round(BLOCK_SECONDS * sr);
    const from = refClips[0].startSec;
    const to = refClips[refClips.length - 1].stopSec;
    const env = new Float64Array(Math.max(1, Math.ceil(((to - from) * sr) / blockFrames)));
    for (const c of refClips) {
      const { samples } = await readTimeline(session, reader, c, c.startSec, Math.floor((c.stopSec - c.startSec) * sr));
      const e = AlignDSP.envelope(samples, blockFrames);
      const offset = Math.round(((c.startSec - from) * sr) / blockFrames);
      for (let i = 0; i < e.length && offset + i < env.length; i++) env[offset + i] += e[i];
    }
    const winBlocks = Math.round(WINDOW_SECONDS / BLOCK_SECONDS);
    const margin = MAX_LAG_SECONDS + 0.01;
    const covered = (startBlock) => {
      const a = from + startBlock * BLOCK_SECONDS;
      const b = a + WINDOW_SECONDS;
      if (a - margin < 0 || !clipCovering(refClips, a, b)) return false;
      for (const t of others) {
        const clips = clipsOf.get(t.id);
        if (clips.length && !clipCovering(clips, a - margin, b + margin)) return false;
      }
      return true;
    };
    const windows = [];
    for (let w = 0; w < WINDOWS; w++) {
      const at = AlignDSP.loudestWindow(env, winBlocks, (s) => covered(s) && windows.every((u) => Math.abs(u - s) >= winBlocks));
      if (at < 0) break;
      windows.push(at);
    }
    if (!windows.length) throw new Error(`Couldn't find ${WINDOW_SECONDS} seconds where the reference and every chosen track all have audio.`);
    const windowSecs = windows.map((b) => from + b * BLOCK_SECONDS);

    // 2. The reference's spectrum in each window, computed once.
    const preps = [];
    for (const a of windowSecs) {
      const { samples } = await readTimeline(session, reader, clipCovering(refClips, a, a + WINDOW_SECONDS), a, winFrames);
      preps.push(AlignDSP.prepareReference(samples, maxLag, sr));
    }

    // 3. Each track, in every window.
    const results = [];
    for (const t of others) {
      const base = { trackId: t.id, name: t.name.value ?? t.id };
      onProgress(t.id, 'reading');
      try {
        const clips = clipsOf.get(t.id);
        if (!clips.length) throw new Error('no audio clips');
        const rate = (await reader.header(clips[0].path)).sampleRate;
        if (rate !== sr) throw new Error(`recorded at ${rate / 1000} kHz, the reference at ${sr / 1000} kHz`);
        const per = [];
        for (let w = 0; w < windowSecs.length; w++) {
          const a = windowSecs[w];
          const c = clipCovering(clips, a - margin, a + WINDOW_SECONDS + margin);
          const { samples } = await readTimeline(session, reader, c, a - maxLag / sr, winFrames + 2 * maxLag);
          per.push(AlignDSP.measure(preps[w], samples));
          await new Promise((r) => setTimeout(r, 0)); // keep the page responsive between FFTs
        }
        results.push({ ...base, ...combine(per, sr) });
      } catch (e) {
        results.push({ ...base, error: e?.message ?? String(e) });
      }
      onProgress(t.id, 'done');
    }
    return { windows: windowSecs, sampleRate: sr, results };
  }

  /** One answer from the windows: the median lag, how far apart they were, and the polarity they agree on. */
  function combine(per, sr) {
    const live = per.filter((p) => !p.silent);
    if (!live.length) return { error: 'silent where the kit plays' };
    const lags = live.map((p) => p.lag).sort((a, b) => a - b);
    const lag = lags[Math.floor(lags.length / 2)];
    const spread = lags[lags.length - 1] - lags[0];
    const pols = live.map((p) => p.polarity);
    // Flip only when every window says flipped.
    const polarity = pols.every((p) => p === -1) ? -1 : pols.every((p) => p === 1) ? 1 : 0;
    const tol = Math.max(2, Math.round(sr / 24000)); // 2 samples at 48 kHz
    let confidence = spread <= tol ? 'high' : spread <= tol * 6 ? 'medium' : 'low';
    if (live.length < 2 && confidence === 'high') confidence = 'medium';
    const correlation = live.reduce((s, p) => s + p.correlation, 0) / live.length;
    return { lag, spread, sampleRate: sr, ms: (lag / sr) * 1000, polarity, confidence, correlation };
  }

  // ---------- What to do with each track ----------

  /** The controls that flip a track's polarity: the mono one, or both sides of a stereo track. */
  function invertControls(track) {
    const ids = (track.controls.items ?? []).map((c) => c.id);
    if (ids.includes('input_trim_invert_mono')) return [track.controls.get('input_trim_invert_mono')];
    if (ids.includes('input_trim_invert_left')) return ['input_trim_invert_left', 'input_trim_invert_right'].filter((n) => ids.includes(n)).map((n) => track.controls.get(n));
    return [];
  }
  const isInverted = (track) => invertControls(track).some((c) => c.real.value === true || c.value.value === 1);

  /**
   * The starting switches for each result: align when the answer held across the song and it isn't
   * a room mic, and set polarity so the track matches the reference as heard (the reference's own
   * flip included). An unsure polarity is left as it is.
   */
  async function defaultChoices(session, referenceId, results) {
    const ref = session.tracks.byId(referenceId);
    await ref.controls.load();
    const refInv = isInverted(ref);
    const out = {};
    for (const r of results) {
      const t = session.tracks.byId(r.trackId);
      await t.controls.load();
      const invertNow = isInverted(t);
      const canFlip = invertControls(t).length > 0;
      let invert = invertNow;
      const room = isRoomName(r.name);
      const sure = !r.error && r.confidence !== 'low';
      // Room mics are left as they are by default: late on purpose, and their polarity against a
      // close reference is a matter of taste.
      if (canFlip && sure && !room && (r.polarity === -1 || r.polarity === 1)) invert = (r.polarity === -1) !== refInv;
      out[r.trackId] = { align: sure && !room && r.lag !== 0, invert, invertNow, canFlip, suggestInvert: (r.polarity === -1) !== refInv && r.polarity !== 0 };
    }
    return out;
  }

  /**
   * How a shift is made on one clip. 'slip' when the file has audio to spare; else 'move' the clip;
   * else 'trim' (pulling earlier a clip that starts at zero and runs to the end of its file: trim
   * the tail by the shift, then slip). `shiftNs` > 0 moves the audio later.
   */
  function clipPlan(c, shiftNs) {
    const n = Math.abs(shiftNs);
    const srcStart = c.clip.sourceStart.value ?? 0;
    const srcStop = c.clip.sourceStop.value ?? 0;
    const srcLen = c.source.length?.value ?? srcStop;
    if (shiftNs > 0) return srcStart >= n ? 'slip' : 'move';
    if (srcLen - srcStop >= n) return 'slip';
    if (c.startSec >= n / 1e9) return 'move';
    return 'trim';
  }

  /**
   * Apply the switches as ONE undo step. `choices[trackId] = { align, invert, invertNow, canFlip }`.
   * Resolves to `{ undoUid, notes: { trackId: text } }`.
   */
  async function apply(session, results, choices) {
    const tl = session.musical.timeline;
    const notes = {};
    const todo = results.filter((r) => !r.error && choices[r.trackId]);
    await session.transaction('Align drums', async () => {
      for (const r of todo) {
        const ch = choices[r.trackId];
        const track = session.tracks.byId(r.trackId);
        const did = [];
        if (ch.align && r.lag !== 0) {
          const shiftNs = (-r.lag / r.sampleRate) * 1e9; // late (lag > 0) moves earlier
          const clips = await trackClips(session, track);
          if (shiftNs > 0) clips.reverse(); // later: last clip first, so none runs over one not yet moved
          for (const c of clips) {
            const plan = clipPlan(c, shiftNs);
            if (plan === 'slip') {
              await c.clip.slip(shiftNs);
            } else if (plan === 'move') {
              await c.clip.move(Math.round(tl.tickAtSeconds(c.startSec + shiftNs / 1e9)));
              did.push('moved the clip');
            } else {
              await c.clip.trim(c.clip.start.value, Math.round(tl.tickAtSeconds(c.stopSec + shiftNs / 1e9 - 0.0005)));
              await c.clip.slip(shiftNs);
              did.push('trimmed the clip end');
            }
          }
          did.unshift(`${shiftNs > 0 ? 'later' : 'earlier'} by ${Math.abs(r.lag)} smp`);
        }
        if (ch.canFlip && ch.invert !== ch.invertNow) {
          for (const ctl of invertControls(track)) await ctl.real.set(ch.invert);
          did.push(ch.invert ? 'polarity flipped' : 'polarity restored');
        }
        if (did.length) notes[r.trackId] = [...new Set(did)].join(', ');
      }
    });
    return { undoUid: session.undoUid.value, notes };
  }

  /** Display text for an offset. A positive number means the track is late. */
  function offsetText(r) {
    if (!r || r.error) return { ms: '—', samples: '—' };
    const sign = r.lag > 0 ? '+' : r.lag < 0 ? '−' : '';
    return { ms: `${sign}${Math.abs(r.ms).toFixed(2)} ms`, samples: `${sign}${Math.abs(r.lag)} smp` };
  }

  globalThis.AddOnLogic = {
    isDrumName, isRoomName, pickReference, trackChoices, trackClips, analyse, combine, defaultChoices, clipPlan, apply,
    invertControls, isInverted, offsetText,
    constants: { WINDOW_SECONDS, WINDOWS, MAX_LAG_SECONDS },
  };
})();
