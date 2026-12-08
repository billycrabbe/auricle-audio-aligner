// auricle Drum Aligner: the signal processing. No DOM and no LUNA here, so it runs the same in
// LUNA's web view, in Node tests, and against real session files on disk.
//
// How a track is measured against the reference:
//   1. Take the same stretch of timeline from both files (a few seconds where the kit is loud).
//   2. Cross-correlate them with a partly whitened spectrum (GCC-PHAT, beta 0.75). Plain
//      correlation is dominated by low end, so a kick or tom gives a broad, smeared peak; whitening
//      sharpens the peak to the sample while keeping enough weight on the bands that carry signal.
//   3. The lag of the biggest peak is the offset. Its sign, checked against plain correlation at
//      that same lag, says whether the polarity is flipped. If the two disagree we call the
//      polarity unsure and leave it alone.

(function () {
  'use strict';

  // ---------- WAV ----------

  /**
   * Parse a WAV header from the first bytes of a file. Returns the format and where the sample
   * data starts, or throws with a readable message.
   */
  function parseWavHeader(buffer) {
    const v = new DataView(buffer);
    const tag = (o) => String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));
    if (buffer.byteLength < 12 || (tag(0) !== 'RIFF' && tag(0) !== 'RF64') || tag(8) !== 'WAVE') {
      throw new Error('not a WAV file');
    }
    let o = 12;
    let fmt;
    while (o + 8 <= buffer.byteLength) {
      const id = tag(o);
      const size = v.getUint32(o + 4, true);
      if (id === 'fmt ') {
        let format = v.getUint16(o + 8, true);
        const channels = v.getUint16(o + 10, true);
        const sampleRate = v.getUint32(o + 12, true);
        const blockAlign = v.getUint16(o + 20, true);
        const bits = v.getUint16(o + 22, true);
        if (format === 0xfffe && size >= 26) format = v.getUint16(o + 32, true); // WAVE_FORMAT_EXTENSIBLE sub-format
        fmt = { format, channels, sampleRate, blockAlign, bits };
      } else if (id === 'data') {
        if (!fmt) throw new Error('WAV data before its format');
        if (!((fmt.format === 1 && [16, 24, 32].includes(fmt.bits)) || (fmt.format === 3 && [32, 64].includes(fmt.bits)))) {
          throw new Error(`unsupported WAV format ${fmt.format}/${fmt.bits}-bit`);
        }
        // An RF64 data chunk carries 0xFFFFFFFF here; the true size is in ds64, which we do not need:
        // reads past the end of the file come back short and are zero-padded.
        const dataBytes = size === 0xffffffff ? Infinity : size;
        return { ...fmt, dataOffset: o + 8, frames: Math.floor(dataBytes / fmt.blockAlign) };
      }
      o += 8 + size + (size & 1);
    }
    throw new Error('WAV header not found in the first bytes of the file');
  }

  /** Decode interleaved PCM bytes to one mono Float32Array (channels summed and averaged). */
  function decodeMono(buffer, fmt, frames) {
    const v = new DataView(buffer);
    const n = Math.min(frames, Math.floor(buffer.byteLength / fmt.blockAlign));
    const out = new Float32Array(frames);
    const ch = fmt.channels;
    const bps = fmt.bits / 8;
    const scale = 1 / ch;
    for (let i = 0; i < n; i++) {
      let sum = 0;
      for (let c = 0; c < ch; c++) {
        const p = i * fmt.blockAlign + c * bps;
        let s;
        if (fmt.format === 3) s = fmt.bits === 32 ? v.getFloat32(p, true) : v.getFloat64(p, true);
        else if (fmt.bits === 16) s = v.getInt16(p, true) / 32768;
        else if (fmt.bits === 24) s = ((v.getUint8(p) | (v.getUint8(p + 1) << 8) | (v.getInt8(p + 2) << 16))) / 8388608;
        else s = v.getInt32(p, true) / 2147483648;
        sum += s;
      }
      out[i] = sum * scale;
    }
    return out;
  }

  // ---------- FFT ----------

  /** In-place iterative radix-2 FFT on separate real and imaginary arrays. */
  function fft(re, im, inverse) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const ang = ((inverse ? 2 : -2) * Math.PI) / len;
      const wr = Math.cos(ang);
      const wi = Math.sin(ang);
      const half = len >> 1;
      for (let i = 0; i < n; i += len) {
        let cr = 1;
        let ci = 0;
        for (let k = 0; k < half; k++) {
          const a = i + k;
          const b = a + half;
          const xr = re[b] * cr - im[b] * ci;
          const xi = re[b] * ci + im[b] * cr;
          re[b] = re[a] - xr; im[b] = im[a] - xi;
          re[a] += xr; im[a] += xi;
          const t = cr * wr - ci * wi;
          ci = cr * wi + ci * wr;
          cr = t;
        }
      }
    }
    if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
  }

  const nextPow2 = (n) => 2 ** Math.ceil(Math.log2(Math.max(2, n)));

  // ---------- Measuring ----------

  /**
   * Prepare the reference once: its spectrum, reused for every track.
   * `ref` is `windowLength` samples of the reference; `maxLag` the largest offset searched, in samples.
   */
  function prepareReference(ref, maxLag, sampleRate) {
    const W = ref.length;
    const N = nextPow2(W + 2 * maxLag);
    const re = new Float64Array(N);
    const im = new Float64Array(N);
    re.set(ref);
    fft(re, im, false);
    let energy = 0;
    for (let i = 0; i < W; i++) energy += ref[i] * ref[i];
    return { N, W, maxLag, sampleRate, re, im, ref, energy };
  }

  /**
   * Measure one track against the prepared reference.
   * `target` must hold `W + 2 * maxLag` samples starting `maxLag` samples before the reference window.
   * Returns `{ lag, polarity, confidence, correlation }`:
   *   lag > 0: the track is late by that many samples (it needs to move earlier).
   *   polarity: 1 in phase, -1 flipped, 0 unsure.
   *   confidence: peak height over the correlation's spread (above ~8 is a clear, single peak).
   *   correlation: plain normalised correlation at the found lag, -1..1.
   */
  function measure(prep, target, options = {}) {
    const beta = options.beta ?? 0.75;
    const { N, W, maxLag, sampleRate } = prep;
    const re = new Float64Array(N);
    const im = new Float64Array(N);
    re.set(target.subarray(0, Math.min(target.length, N)));
    fft(re, im, false);

    const lo = Math.max(1, Math.floor((30 * N) / sampleRate));
    const hi = Math.min(N / 2 - 1, Math.ceil((Math.min(18000, 0.45 * sampleRate) * N) / sampleRate));

    // Cross-spectrum X * conj(R), partly whitened, band-limited to 30 Hz .. 18 kHz.
    let maxMag = 0;
    for (let k = 0; k <= N / 2; k++) {
      const gr = re[k] * prep.re[k] + im[k] * prep.im[k];
      const gi = im[k] * prep.re[k] - re[k] * prep.im[k];
      const m = Math.hypot(gr, gi);
      if (m > maxMag) maxMag = m;
      re[k] = gr; im[k] = gi;
    }
    const eps = maxMag * 1e-9 + 1e-30;
    for (let k = 0; k <= N / 2; k++) {
      if (k < lo || k > hi) { re[k] = 0; im[k] = 0; continue; }
      const w = 1 / (Math.pow(Math.hypot(re[k], im[k]), beta) + eps);
      re[k] *= w; im[k] *= w;
    }
    // Hermitian mirror so the inverse is real.
    for (let k = 1; k < N / 2; k++) { re[N - k] = re[k]; im[N - k] = -im[k]; }
    fft(re, im, true);

    // c[k] for k in 0..2*maxLag is the correlation at lag (k - maxLag).
    let best = 0;
    let bestK = maxLag;
    let sumSq = 0;
    for (let k = 0; k <= 2 * maxLag; k++) {
      const c = re[k];
      sumSq += c * c;
      if (Math.abs(c) > Math.abs(best)) { best = c; bestK = k; }
    }
    const rms = Math.sqrt(sumSq / (2 * maxLag + 1)) || 1e-30;
    const lag = bestK - maxLag;
    // Sub-sample: fit a parabola through the peak and its two neighbours.
    let frac = 0;
    if (bestK > 0 && bestK < 2 * maxLag) {
      const s = Math.sign(best) || 1;
      const a = s * re[bestK - 1];
      const b = s * re[bestK];
      const c = s * re[bestK + 1];
      const den = a - 2 * b + c;
      if (den < 0) frac = Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den));
    }

    // Plain correlation at that lag, for the polarity cross-check and a familiar -1..1 number.
    let xy = 0;
    let xx = 0;
    for (let i = 0; i < W; i++) {
      const x = target[i + bestK] ?? 0;
      xy += x * prep.ref[i];
      xx += x * x;
    }
    const correlation = xx > 0 && prep.energy > 0 ? xy / Math.sqrt(xx * prep.energy) : 0;
    const peakSign = Math.sign(best);
    const plainSign = Math.abs(correlation) < 0.02 ? 0 : Math.sign(correlation);
    const polarity = peakSign === plainSign || plainSign === 0 ? (plainSign === 0 ? (Math.abs(best) / rms > 12 ? peakSign : 0) : peakSign) : 0;

    return { lag, exact: lag + frac, polarity, confidence: Math.abs(best) / rms, correlation, silent: xx === 0 };
  }

  /**
   * Pick the loudest stretch of the reference to measure on: the start (in samples, from the
   * start of `env`'s block grid) of the `windowBlocks`-long run with the most energy.
   * `env` holds one energy value per block; `allowed(block)` says whether a window may start there.
   */
  function loudestWindow(env, windowBlocks, allowed = () => true) {
    let best = -1;
    let bestAt = -1;
    let run = 0;
    for (let i = 0; i < env.length; i++) {
      run += env[i];
      if (i >= windowBlocks) run -= env[i - windowBlocks];
      const start = i - windowBlocks + 1;
      if (start >= 0 && allowed(start) && run > best) { best = run; bestAt = start; }
    }
    return bestAt;
  }

  /** Energy per block of `blockSize` samples. */
  function envelope(samples, blockSize) {
    const out = new Float64Array(Math.ceil(samples.length / blockSize));
    for (let i = 0; i < samples.length; i++) out[(i / blockSize) | 0] += samples[i] * samples[i];
    return out;
  }

  // ---------- Hits ----------

  /**
   * Find the reference's hits: sharp rises in high-passed energy (the attack of a drum, not the
   * swell of a cymbal), at least `minGapSec` apart, loud enough to count. Returns the strongest
   * `maxHits`, in time order, as `{ index, strength }` (index = the sample where the attack starts).
   */
  function detectHits(x, sampleRate, options = {}) {
    const maxHits = options.maxHits ?? 48;
    const minGap = Math.round((options.minGapSec ?? 0.12) * sampleRate);
    const hop = Math.max(1, Math.round(sampleRate / 1000)); // 1 ms frames
    const frames = Math.floor((x.length - 1) / hop);
    if (frames < 40) return [];
    // Energy of the first difference: a cheap high-pass that favours attacks over low-end boom.
    const e = new Float64Array(frames);
    for (let f = 0; f < frames; f++) {
      let s = 0;
      for (let i = f * hop + 1; i < (f + 1) * hop + 1; i++) { const d = x[i] - x[i - 1]; s += d * d; }
      e[f] = s;
    }
    let maxE = 0;
    for (const v of e) if (v > maxE) maxE = v;
    if (maxE <= 0) return [];
    // Onset strength: this frame's energy over the average of the 20 ms before it.
    const back = 20;
    const strength = new Float64Array(frames);
    let run = 0;
    for (let f = 0; f < frames; f++) {
      if (f >= back) {
        const before = run / back + maxE * 1e-6;
        strength[f] = e[f] > maxE * 0.02 ? e[f] / before : 0;
      }
      run += e[f];
      if (f >= back) run -= e[f - back];
    }
    // Peaks: rises of at least 8x (9 dB) that are the biggest within the gap either side.
    const gapF = Math.max(1, Math.round(minGap / hop));
    const hits = [];
    for (let f = back; f < frames; f++) {
      const s = strength[f];
      if (s < 8) continue;
      let isMax = true;
      for (let g = Math.max(0, f - gapF); g <= Math.min(frames - 1, f + gapF); g++) if (strength[g] > s || (strength[g] === s && g < f)) { isMax = false; break; }
      if (!isMax) continue;
      // Loudness of the hit itself: energy over the next 10 ms.
      let loud = 0;
      for (let g = f; g < Math.min(frames, f + 10); g++) loud += e[g];
      hits.push({ index: f * hop, strength: loud });
    }
    hits.sort((a, b) => b.strength - a.strength);
    return hits.slice(0, maxHits).sort((a, b) => a.index - b.index);
  }

  const api = { parseWavHeader, decodeMono, fft, nextPow2, prepareReference, measure, loudestWindow, envelope, detectHits };
  globalThis.AlignDSP = api;
})();
