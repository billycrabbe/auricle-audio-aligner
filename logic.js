// auricle Audio Aligner: the session side. No DOM here, so the tests can run it against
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
  // Instruments recorded on more than one source at once: a DI plus one or more amp or cab mics.
  const DI_RE = /\b(di|d\.i\.?|direct|line|di ?box)\b/i;
  const LAYER_RE = /\b(di|d\.i\.?|direct|line|amp|amps|cab|cabinet|speaker|spkr|sm57|57|121|ribbon|reamp|re-amp|mic|mics)\b/i;

  // Measuring setup.
  const WINDOW_SECONDS = 4; // length of each stretch measured
  const WINDOWS = 5; // separate stretches, to check the answer holds across the song
  const MAX_LAG_SECONDS = 0.05; // +/- 50 ms: close mics, overheads and most rooms
  const BLOCK_SECONDS = 0.1;
  const PREVIEW_PRE = 0.004; // hit view: from just before the attack
  const PREVIEW_SECONDS = 0.03; // ... for 30 ms
  const REF_WEIGHT = 0.66; // choosing where to measure: 0 = where the track is loud, 1 = where the reference is

  /** A name without the `_1` LUNA adds to recorded track names, for matching. */
  const plainName = (name) => String(name ?? '').replace(/_\d+$/, '').replace(/_/g, ' ');

  const isDrumName = (name) => DRUM_RE.test(plainName(name));
  const isDiName = (name) => DI_RE.test(plainName(name));
  const isLayerName = (name) => !isDrumName(name) && LAYER_RE.test(plainName(name));
  const isRoomName = (name) => ROOM_RE.test(plainName(name));

  /**
   * The default reference: the snare top (what a full kit is usually lined up to), else a mono
   * overhead, else the first overhead, else the first drum track.
   */
  function pickReference(tracks) {
    const names = tracks.map((t) => plainName(t.name.value));
    const snare = (n) => /\b(snare|snr|sn)\b/i.test(n) && !/\b(bottom|btm|bot|under|bt)\b/i.test(n);
    let i = names.findIndex((n) => snare(n) && /\btop\b/i.test(n) && !/\b(condenser|cond)\b/i.test(n));
    if (i < 0) i = names.findIndex((n) => snare(n));
    if (i < 0) i = names.findIndex((n) => OH_RE.test(n) && /mono|center|centre/i.test(n));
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

  /**
   * The default reference among DI and amp tracks: the DI, since it has no mic or speaker in
   * the way and so comes first. Else the first of them.
   */
  function pickLayerReference(tracks) {
    const i = tracks.findIndex((t) => isDiName(t.name.value));
    return tracks[i < 0 ? 0 : i]?.id;
  }

  /**
   * Rows for the track picker: every audio track, the suggested ones marked, and the default
   * reference. A session with drums suggests the drum tracks (reference: the snare top);
   * one without suggests its DI and amp tracks (reference: the DI).
   */
  function trackChoices(session) {
    const tracks = audioTracks(session);
    const drums = tracks.filter((t) => isDrumName(t.name.value));
    const layers = tracks.filter((t) => isLayerName(t.name.value));
    const kind = drums.length >= 2 ? 'drums' : layers.length >= 2 ? 'layers' : 'none';
    const suggested = new Set((kind === 'drums' ? drums : kind === 'layers' ? layers : []).map((t) => t.id));
    const referenceId = kind === 'drums' ? pickReference(drums) : kind === 'layers' ? pickLayerReference(layers) : tracks[0]?.id;
    return {
      kind,
      referenceId,
      tracks: tracks.map((t) => ({
        id: t.id, name: t.name.value ?? t.id, color: t.color?.value,
        suggested: suggested.has(t.id), drum: isDrumName(t.name.value), room: isRoomName(t.name.value),
      })),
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
   * Loudness of a track along the timeline: energy per BLOCK_SECONDS block, `blocks` long, from
   * `from` seconds. Uses LUNA's coarse waveform overview (32 peaks a second, no file read) when the
   * reader offers it, else reads the audio.
   */
  async function trackEnvelope(session, reader, clips, from, blocks) {
    const env = new Float64Array(blocks);
    for (const c of clips) {
      const ov = reader.overview ? await reader.overview(c.source) : undefined;
      if (ov) {
        // Peaks are in file time; the clip plays them from its start (warps ignored: this only
        // chooses where to measure).
        const srcStartSec = (c.clip.sourceStart.value ?? 0) / 1e9;
        const first = Math.floor(srcStartSec * ov.binsPerSecond);
        const last = Math.ceil(((c.clip.sourceStop.value ?? 0) / 1e9) * ov.binsPerSecond);
        for (let i = Math.max(0, first); i < Math.min(last, ov.peaks.length); i++) {
          const t = c.startSec + i / ov.binsPerSecond - srcStartSec;
          const b = Math.floor((t - from) / BLOCK_SECONDS);
          if (b >= 0 && b < blocks) env[b] += ov.peaks[i] * ov.peaks[i];
        }
      } else {
        const sr = (await reader.header(c.path)).sampleRate;
        const { samples } = await readTimeline(session, reader, c, c.startSec, Math.floor((c.stopSec - c.startSec) * sr));
        const blockFrames = Math.round(BLOCK_SECONDS * sr);
        const e = AlignDSP.envelope(samples, blockFrames);
        const offset = Math.round((c.startSec - from) / BLOCK_SECONDS);
        for (let i = 0; i < e.length; i++) if (offset + i >= 0 && offset + i < blocks) env[offset + i] += e[i];
      }
    }
    return env;
  }

  /**
   * Measure every track in `trackIds` against `referenceId`.
   * `reader` is `{ header(path) -> { sampleRate }, read(path, startFrame, frames) -> Float32Array,
   * overview?(source) -> { binsPerSecond, peaks } }` (frames outside the file come back as silence).
   * `onProgress(trackId, state)` reports 'reading' and 'done' per track.
   *
   * Each track is measured in its OWN loudest stretches (where both it and the reference are loud),
   * so a tom is measured in the fills, not in a chorus of cymbals.
   *
   * Resolves to `{ sampleRate, results }`, one result per track:
   *   { trackId, name, lag (samples at the file rate, to 0.1, > 0 = late), ms, polarity (1, -1, 0 unsure),
   *     confidence ('high' | 'medium' | 'low'), spread (samples between the agreeing windows), windows, error? }
   */
  async function analyse(session, { referenceId, trackIds, reader, onProgress = () => {}, refWeight = REF_WEIGHT }) {
    await session.loadSources();
    const ref = session.tracks.byId(referenceId);
    if (!ref) throw new Error('Pick a reference track.');
    const refClips = await trackClips(session, ref);
    if (!refClips.length) throw new Error(`${ref.name.value} has no audio to measure against.`);
    const others = trackIds.filter((id) => id !== referenceId).map((id) => session.tracks.byId(id)).filter(Boolean);

    const sr = (await reader.header(refClips[0].path)).sampleRate;
    const maxLag = Math.round(MAX_LAG_SECONDS * sr);
    const winFrames = Math.round(WINDOW_SECONDS * sr);
    const winBlocks = Math.round(WINDOW_SECONDS / BLOCK_SECONDS);
    const margin = MAX_LAG_SECONDS + 0.01;
    const from = refClips[0].startSec;
    const blocks = Math.max(1, Math.ceil((refClips[refClips.length - 1].stopSec - from) / BLOCK_SECONDS));
    const norm = (env) => {
      let m = 0;
      for (const v of env) if (v > m) m = v;
      return m > 0 ? env.map((v) => v / m) : env;
    };
    const refEnv = norm(await trackEnvelope(session, reader, refClips, from, blocks));

    // The reference's spectrum per window start, shared by every track that measures there.
    const preps = new Map();
    const prepAt = async (block) => {
      if (!preps.has(block)) {
        const a = from + block * BLOCK_SECONDS;
        const { samples } = await readTimeline(session, reader, clipCovering(refClips, a, a + WINDOW_SECONDS), a, winFrames);
        preps.set(block, AlignDSP.prepareReference(samples, maxLag, sr));
      }
      return preps.get(block);
    };

    const results = [];
    for (const t of others) {
      const base = { trackId: t.id, name: t.name.value ?? t.id };
      onProgress(t.id, 'reading');
      try {
        const clips = await trackClips(session, t);
        if (!clips.length) throw new Error('no audio clips');
        const rate = (await reader.header(clips[0].path)).sampleRate;
        if (rate !== sr) throw new Error(`recorded at ${rate / 1000} kHz, the reference at ${sr / 1000} kHz`);

        // Where this track and the reference are both loud: the product of their levels.
        const env = norm(await trackEnvelope(session, reader, clips, from, blocks));
        const score = new Float64Array(blocks);
        for (let i = 0; i < blocks; i++) score[i] = Math.pow(env[i], 1 - refWeight) * Math.pow(refEnv[i], refWeight);
        const ok = (s) => {
          const a = from + s * BLOCK_SECONDS;
          return a - margin >= 0 && !!clipCovering(refClips, a, a + WINDOW_SECONDS) && !!clipCovering(clips, a - margin, a + WINDOW_SECONDS + margin);
        };
        const starts = [];
        for (let w = 0; w < WINDOWS; w++) {
          const at = AlignDSP.loudestWindow(score, winBlocks, (s) => ok(s) && starts.every((u) => Math.abs(u - s) >= winBlocks));
          if (at < 0) break;
          starts.push(at);
        }
        if (!starts.length) throw new Error(`no ${WINDOW_SECONDS} s stretch shared with the reference`);

        const per = [];
        let preview;
        for (const s of starts) {
          const a = from + s * BLOCK_SECONDS;
          const c = clipCovering(clips, a - margin, a + WINDOW_SECONDS + margin);
          const { samples } = await readTimeline(session, reader, c, a - maxLag / sr, winFrames + 2 * maxLag);
          const prep = await prepAt(s);
          per.push(AlignDSP.measure(prep, samples));
          // The hit view: the reference's strongest hit in the first stretch, and the track around it.
          if (!preview) {
            const [hit] = AlignDSP.detectHits(prep.ref, sr, { maxHits: 1 });
            const pre = Math.round(PREVIEW_PRE * sr);
            const len = Math.round(PREVIEW_SECONDS * sr);
            if (hit && hit.index - pre >= 0 && hit.index - pre + len <= prep.ref.length) {
              const i0 = hit.index - pre;
              preview = { ref: prep.ref.slice(i0, i0 + len), track: samples.slice(i0, i0 + len + 2 * maxLag), pre, maxLag, sampleRate: sr };
            }
          }
          await new Promise((r) => setTimeout(r, 0)); // keep the page responsive between FFTs
        }
        results.push({ ...base, ...combine(per, sr), windows: starts.map((s) => from + s * BLOCK_SECONDS), preview });
      } catch (e) {
        results.push({ ...base, error: e?.message ?? String(e) });
      }
      onProgress(t.id, 'done');
    }
    return { sampleRate: sr, results };
  }

  /**
   * One answer from the windows. The median, then the windows that agree with it within a sample
   * (an odd fill or a cymbal swell can throw one off). The answer is their mean, to a tenth of a
   * sample. High: at least 4 of 5 agree to the sample; medium: a majority agree within 6;
   * low: no majority. Polarity flips only when every agreeing window says so.
   */
  function combine(per, sr) {
    const live = per.filter((p) => !p.silent);
    if (!live.length) return { error: 'silent where the kit plays' };
    const exact = (p) => p.exact ?? p.lag;
    const sorted = live.map(exact).sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    const unit = sr / 48000; // a sample at 48 kHz, scaled
    const near = (tol) => live.filter((p) => Math.abs(exact(p) - median) <= tol * unit);
    const tight = near(1);
    const loose = near(6);
    const majority = Math.floor(live.length / 2) + 1;
    const agree = tight.length >= majority ? tight : loose.length >= majority ? loose : live;
    const lag = Math.round((agree.reduce((s, p) => s + exact(p), 0) / agree.length) * 10) / 10;
    const vals = agree.map(exact);
    const spread = Math.round((Math.max(...vals) - Math.min(...vals)) * 10) / 10;
    let confidence = tight.length >= Math.max(majority, live.length - 1) && live.length >= 3 ? 'high' : loose.length >= majority ? 'medium' : 'low';
    if (live.length < 3 && confidence === 'high') confidence = 'medium';
    const pols = agree.map((p) => p.polarity);
    const polarity = pols.every((p) => p === -1) ? -1 : pols.every((p) => p === 1) ? 1 : 0;
    const correlation = agree.reduce((s, p) => s + p.correlation, 0) / agree.length;
    return { lag, spread, agree: agree.length, of: live.length, sampleRate: sr, ms: (lag / sr) * 1000, polarity, confidence, correlation };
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
      out[r.trackId] = { align: sure && !room && Math.abs(r.lag) >= 0.5, invert, invertNow, refInvert: refInv, canFlip, suggestInvert: (r.polarity === -1) !== refInv && r.polarity !== 0 };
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
    await session.transaction('Align tracks', async () => {
      for (const r of todo) {
        const ch = choices[r.trackId];
        const track = session.tracks.byId(r.trackId);
        const did = [];
        if (ch.align && Math.abs(r.lag) >= 0.5) {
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
          did.unshift(`${shiftNs > 0 ? 'later' : 'earlier'} by ${Math.abs(r.lag).toFixed(1)} smp`);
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
    return { ms: `${sign}${Math.abs(r.ms).toFixed(3)} ms`, samples: `${sign}${Math.abs(r.lag).toFixed(1)}` };
  }

  globalThis.AddOnLogic = {
    isDrumName, isRoomName, isDiName, isLayerName, pickReference, pickLayerReference, trackChoices, trackClips, analyse, combine, defaultChoices, clipPlan, apply,
    invertControls, isInverted, offsetText,
    constants: { WINDOW_SECONDS, WINDOWS, MAX_LAG_SECONDS },
  };
})();
