// Runs against Luna.MockEngine and synthetic drums: no LUNA needed. `npm test`.
import { describe, expect, it } from 'vitest';
import { Luna } from '@uaudio/luna-builder-sdk';

globalThis.Luna = Luna; // dsp.js and logic.js are classic scripts that read globals
await import('../dsp.js');
await import('../logic.js');
const D = globalThis.AlignDSP;
const L = globalThis.AddOnLogic;

const SR = 48000;
const B = Luna.TICKS_PER_BEAT; // 120 bpm: two beats a second

// A fake kit: decaying noise bursts (hits) at irregular times, so there is one right answer.
function kit(seconds, seed = 1) {
  let s = seed;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647) * 2 - 1;
  const x = new Float32Array(seconds * SR);
  let t = 0.05;
  while (t < seconds - 0.3) {
    const at = Math.round(t * SR);
    const amp = 0.3 + 0.6 * Math.abs(rnd());
    for (let i = 0; i < 0.12 * SR && at + i < x.length; i++) x[at + i] += amp * rnd() * Math.exp(-i / (0.02 * SR));
    t += 0.11 + 0.2 * Math.abs(rnd());
  }
  return x;
}
/** `src` delayed by `lag` samples (negative = early), scaled, plus some noise of its own. */
function mic(src, lag, gain = 1, seed = 7) {
  let s = seed;
  const rnd = () => ((s = (s * 48271) % 2147483647) / 2147483647) * 2 - 1;
  const y = new Float32Array(src.length);
  for (let i = 0; i < y.length; i++) y[i] = gain * (src[i - lag] ?? 0) + 0.02 * rnd();
  return y;
}

describe('measuring', () => {
  it('finds a delay to the sample and a flipped polarity', () => {
    const ref = kit(6);
    const maxLag = 2400;
    const W = 4 * SR;
    const prep = D.prepareReference(ref.subarray(SR, SR + W), maxLag, SR);
    for (const [lag, gain] of [[0, 1], [37, 0.8], [-96, -1.2], [415, 0.5], [-2000, -0.7]]) {
      const y = mic(ref, lag, gain);
      const r = D.measure(prep, y.subarray(SR - maxLag, SR + W + maxLag));
      expect(r.lag).toBe(lag);
      expect(Math.abs(r.exact - lag)).toBeLessThan(0.5);
      expect(r.polarity).toBe(Math.sign(gain));
    }
  });

  it('reads 16-, 24-bit and float WAV', () => {
    const wav = (bits, format, values) => {
      const bps = bits / 8;
      const buf = new ArrayBuffer(44 + values.length * bps);
      const v = new DataView(buf);
      const str = (o, t) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
      str(0, 'RIFF'); v.setUint32(4, 36 + values.length * bps, true); str(8, 'WAVE');
      str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, format, true); v.setUint16(22, 1, true);
      v.setUint32(24, SR, true); v.setUint32(28, SR * bps, true); v.setUint16(32, bps, true); v.setUint16(34, bits, true);
      str(36, 'data'); v.setUint32(40, values.length * bps, true);
      values.forEach((x, i) => {
        const o = 44 + i * bps;
        if (format === 3) v.setFloat32(o, x, true);
        else if (bits === 16) v.setInt16(o, Math.round(x * 32767), true);
        else { const n = Math.round(x * 8388607); v.setUint8(o, n & 255); v.setUint8(o + 1, (n >> 8) & 255); v.setInt8(o + 2, n >> 16); }
      });
      return buf;
    };
    for (const [bits, format] of [[16, 1], [24, 1], [32, 3]]) {
      const buf = wav(bits, format, [0, 0.5, -0.5, 0.25]);
      const h = D.parseWavHeader(buf);
      expect(h).toMatchObject({ sampleRate: SR, channels: 1, bits, frames: 4, dataOffset: 44 });
      const x = D.decodeMono(buf.slice(h.dataOffset), h, 4);
      [0, 0.5, -0.5, 0.25].forEach((want, i) => expect(x[i]).toBeCloseTo(want, 3));
    }
    expect(() => D.parseWavHeader(new ArrayBuffer(16))).toThrow(/not a WAV/);
  });

  it('calls the answer low when the windows disagree, and flips only when all agree', () => {
    const p = (lag, polarity) => ({ lag, polarity, correlation: 0.5, silent: false });
    // An odd window out is ignored; the rest are averaged to a tenth of a sample.
    expect(L.combine([p(10, 1), p(10.4, 1), p(10.2, 1), p(10.2, 1), p(300, -1)], SR)).toMatchObject({ lag: 10.2, confidence: 'high', polarity: 1, agree: 4, of: 5 });
    expect(L.combine([p(10, -1), p(14, -1), p(12, -1), p(90, 1), p(-40, 1)], SR)).toMatchObject({ lag: 12, confidence: 'medium', polarity: -1 });
    expect(L.combine([p(10, -1), p(200, 1), p(-50, -1), p(90, 1), p(400, 1)], SR)).toMatchObject({ confidence: 'low', polarity: 0 });
  });

  it('finds the hits in a kit', () => {
    const x = kit(4);
    const hits = D.detectHits(x, SR, { maxHits: 100 });
    expect(hits.length).toBeGreaterThan(8);
    // Each found hit is at a burst's start, within 2 ms.
    for (const h of hits) {
      let before = 0, after = 0;
      for (let i = 1; i <= 48; i++) { before += Math.abs(x[h.index - 96 - i] ?? 0); after += Math.abs(x[h.index + i]); }
      expect(after).toBeGreaterThan(before);
    }
  });
});

describe('the session', () => {
  it('picks drum tracks, and the snare top as the reference', async () => {
    const engine = new Luna.MockEngine();
    engine.addSession('abc', { name: 'Kit', tracks: ['KICK IN_1', 'SNARE TOP_1', 'OHL_1', 'MONO OH_1', 'ROOM (LARGE)_1', 'Lead Vocal'] });
    await engine.settled();
    const luna = await Luna.connect({ port_: engine.port() });
    const session = await luna.session();
    const c = L.trackChoices(session);
    expect(session.tracks.byId(c.referenceId).name.value).toBe('SNARE TOP_1');
    // No snare: a mono overhead.
    const fake = (names) => names.map((n, i) => ({ id: String(i), name: { value: n } }));
    expect(L.pickReference(fake(['KICK IN', 'SNARE BOTTOM', 'OHL', 'MONO OH']))).toBe('3');
    expect(L.pickReference(fake(['Kick', 'Snare Btm', 'Snare Top Condenser', 'Snare Top']))).toBe('3');
    expect(c.tracks.filter((t) => t.drum).map((t) => t.name)).toEqual(['KICK IN_1', 'SNARE TOP_1', 'OHL_1', 'MONO OH_1', 'ROOM (LARGE)_1']);
    expect(c.tracks.filter((t) => t.room).map((t) => t.name)).toEqual(['ROOM (LARGE)_1']);
    await luna.close();
  });

  it('without drums, suggests the DI and amp tracks with the DI as the reference', async () => {
    const engine = new Luna.MockEngine();
    engine.addSession('abc', { name: 'Bass', tracks: ['Bass Amp 57_1', 'Bass DI_1', 'Gtr Cab 121_1', 'Lead Vocal'] });
    await engine.settled();
    const luna = await Luna.connect({ port_: engine.port() });
    const session = await luna.session();
    const c = L.trackChoices(session);
    expect(c.kind).toBe('layers');
    expect(session.tracks.byId(c.referenceId).name.value).toBe('Bass DI_1');
    expect(c.tracks.filter((t) => t.suggested).map((t) => t.name)).toEqual(['Bass Amp 57_1', 'Bass DI_1', 'Gtr Cab 121_1']);
    await luna.close();
  });

  // A session of four mics on one fake kit, each a whole-file clip from 0, as a recording leaves them.
  async function kitSession() {
    const engine = new Luna.MockEngine();
    const names = ['Kick In', 'Snare Top', 'Snare Bottom', 'Mono OH', 'Room'];
    engine.addSession('abc', { name: 'Kit', tracks: names, packageUid: 'pkg1' });
    const seconds = 30;
    const src = kit(seconds);
    const lags = { 'Kick In': -190, 'Snare Top': -95, 'Snare Bottom': -101, 'Mono OH': 0, Room: 360 };
    const gains = { 'Kick In': 1, 'Snare Top': 1, 'Snare Bottom': -1, 'Mono OH': 1, Room: 0.5 };
    const audio = new Map();
    names.forEach((n, i) => {
      engine.addSource('pkg1', `src${i}`, { name: `${n}.wav`, lengthNs: seconds * 1e9, sampleRate: SR });
      audio.set(`src${i}`, mic(src, lags[n], gains[n], 11 + i));
    });
    await engine.settled();
    const luna = await Luna.connect({ port_: engine.port() });
    const session = await luna.session();
    await session.ready();
    await session.loadSources();
    for (const [i, n] of names.entries()) {
      const track = session.tracks.items.find((t) => t.name.value === n);
      const pl = session.playlistFor(track);
      await pl.clips.load();
      await session.insertClip({ playlistUid: pl.id, sourceUid: `src${i}`, startTick: 0, stopTick: seconds * 2 * B, sourceStartNs: 0, sourceStopNs: seconds * 1e9 });
    }
    await engine.settled();
    // Reads from memory, by the source uid at the end of the path.
    const byPath = (p) => audio.get([...audio.keys()].find((k) => p.includes(k)));
    const reader = {
      async header() { return { sampleRate: SR, frames: seconds * SR }; },
      async read(path, start, frames) {
        const x = byPath(path);
        const out = new Float32Array(frames);
        for (let i = 0; i < frames; i++) out[i] = x[start + i] ?? 0;
        return out;
      },
    };
    const ids = Object.fromEntries(session.tracks.items.map((t) => [t.name.value, t.id]));
    return { engine, luna, session, reader, ids, lags };
  }

  it('measures each mic against the reference from its file', async () => {
    const { luna, session, reader, ids, lags } = await kitSession();
    const res = await L.analyse(session, { referenceId: ids['Mono OH'], trackIds: Object.values(ids), reader });
    expect(res.results[0].windows).toHaveLength(5);
    const by = Object.fromEntries(res.results.map((r) => [r.name, r]));
    for (const n of ['Kick In', 'Snare Top', 'Snare Bottom', 'Room']) {
      expect(Math.abs(by[n].lag - lags[n])).toBeLessThanOrEqual(0.5);
      expect(by[n].confidence).toBe('high');
    }
    expect(by['Snare Bottom'].polarity).toBe(-1);
    expect(by['Snare Top'].polarity).toBe(1);
    const choices = await L.defaultChoices(session, ids['Mono OH'], res.results);
    expect(choices[ids['Room']].align).toBe(false); // rooms stay late by default
    expect(choices[ids['Snare Top']].align).toBe(true);
    await luna.close();
  });

  it('plans a slip, a move or a trim from the audio each clip has to spare', () => {
    const c = (srcStart, srcStop, len, startSec) => ({ clip: { sourceStart: { value: srcStart }, sourceStop: { value: srcStop } }, source: { length: { value: len } }, startSec });
    expect(L.clipPlan(c(5e6, 10e9, 20e9, 0), 2e6)).toBe('slip'); // later, with audio before the clip
    expect(L.clipPlan(c(0, 10e9, 20e9, 0), 2e6)).toBe('move'); // later, clip starts the file: move it
    expect(L.clipPlan(c(0, 10e9, 20e9, 0), -2e6)).toBe('slip'); // earlier, file runs on past the clip
    expect(L.clipPlan(c(0, 20e9, 20e9, 1), -2e6)).toBe('move'); // earlier, whole file, room before it
    expect(L.clipPlan(c(0, 20e9, 20e9, 0), -2e6)).toBe('trim'); // earlier, whole file from zero
  });

  it('aligns the kit in one undo step', async () => {
    const { engine, luna, session, reader, ids } = await kitSession();
    const res = await L.analyse(session, { referenceId: ids['Mono OH'], trackIds: Object.values(ids), reader });
    const choices = await L.defaultChoices(session, ids['Mono OH'], res.results);
    engine.transactions.length = 0;
    const { notes } = await L.apply(session, res.results, choices);
    await engine.settled();
    expect(engine.transactions).toEqual(['begin', 'commit']);
    const tl = session.musical.timeline;
    const clipOf = async (n) => (await L.trackClips(session, session.tracks.byId(ids[n])))[0];
    // Early close mics start at zero with the whole file: they move later by their offset.
    const kick = await clipOf('Kick In');
    expect(tl.seconds(kick.clip.start.value) * SR).toBeCloseTo(190, -0.5);
    expect(notes[ids['Kick In']]).toMatch(/later by 19\d\.\d smp, moved the clip/);
    expect(notes[ids['Room']]).toBeUndefined(); // left alone
    expect((await clipOf('Room')).clip.start.value).toBe(0);
    await luna.close();
  });
});
