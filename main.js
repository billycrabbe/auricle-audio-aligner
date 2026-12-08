// auricle Audio Aligner: the page. Connects to LUNA, follows the focused session, reads the
// recorded files through LUNA, and draws what logic.js works out.

const ADD_ON_ID = 'com.auricleaudio.audio-aligner';
const $ = (id) => document.getElementById(id);

let luna;
let session;
let releases = [];
const keep = (u) => releases.push(u);
const release = () => { for (const u of releases) u(); releases = []; };

// What the page knows. Reset when the session changes.
const state = {
  choices: null, // AddOnLogic.trackChoices()
  included: new Set(),
  referenceId: undefined,
  showAll: false,
  analysis: null, // { sampleRate, results }
  switches: {}, // trackId -> { align, invert, invertNow, refInvert, canFlip, suggestInvert }
  progress: {}, // trackId -> 'reading' | 'done'
  notes: {},
  busy: false,
  guiReady: false,
  applied: null, // { undoUid, beforeUid } once aligned
  showing: 'after',
  selected: undefined, // trackId in the hit view
  hvMode: 'raw', // 'raw' | 'fixed'
};

function setStatus(text, err = false) {
  $('status').textContent = text;
  $('status').classList.toggle('err', err);
}
function setLed(mode) {
  $('led').className = 'led' + (mode ? ` ${mode}` : '');
}

// ---------- Reading the recorded files through LUNA ----------

// LUNA serves each session file to this Add On at a ua-content:// URL (luna.gui.serveMediaFile),
// which answers byte ranges, so only the seconds we measure are read. XMLHttpRequest, not fetch:
// on Windows older LUNA hands out file:/// URLs that fetch() refuses.
function getBytes(url, from, to) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('GET', url);
    x.responseType = 'arraybuffer';
    if (from !== undefined) x.setRequestHeader('Range', `bytes=${from}-${to}`);
    x.onload = () => (x.status === 200 || x.status === 206 || x.status === 0 ? resolve({ status: x.status, buffer: x.response }) : reject(new Error(`LUNA answered ${x.status} reading the file`)));
    x.onerror = () => reject(new Error('LUNA could not serve the file'));
    x.send();
  });
}

function makeReader() {
  const files = new Map(); // path -> { url, header, whole? }
  async function file(path) {
    let f = files.get(path);
    if (!f) {
      const url = await luna.gui.serveMediaFile(ADD_ON_ID, path);
      const { status, buffer } = await getBytes(url, 0, 131071);
      const header = AlignDSP.parseWavHeader(buffer);
      f = { url, header, whole: status === 206 ? undefined : buffer }; // no range support: we got the whole file
      files.set(path, f);
    }
    return f;
  }
  // LUNA's coarse waveform overview (32 peaks a second) says where each track is loud without
  // reading its file. Undefined when LUNA has not analysed the file: then the file is read.
  const overviews = new Map();
  async function overview(source) {
    if (!overviews.has(source.id)) {
      overviews.set(source.id, (async () => {
        const info = await source.overviewInfo({ kind: 'coarse' }).catch(() => undefined);
        if (!info?.count) return undefined;
        const peaks = new Float32Array(info.count);
        let bps = 32;
        for (let i = 0; i < info.count; i += 4096) {
          const page = await source.overview({ index: i, count: Math.min(4096, info.count - i), kind: 'coarse' });
          if (!page) return undefined;
          bps = page.binsPerSecond;
          for (const ch of page.channels) for (let j = 0; j < page.count; j++) {
            const p = Math.max(Math.abs(ch.min[j]), Math.abs(ch.max[j]));
            if (p > peaks[i + j]) peaks[i + j] = p;
          }
        }
        return { binsPerSecond: bps, peaks };
      })().catch(() => undefined));
    }
    return overviews.get(source.id);
  }
  return {
    overview,
    async header(path) { return (await file(path)).header; },
    async read(path, startFrame, frames) {
      const f = await file(path);
      const h = f.header;
      const out = new Float32Array(frames);
      const s = Math.max(0, startFrame);
      const e = Math.min(h.frames, startFrame + frames);
      if (e <= s) return out;
      const a = h.dataOffset + s * h.blockAlign;
      const b = h.dataOffset + e * h.blockAlign;
      const bytes = f.whole ? f.whole.slice(a, b) : (await getBytes(f.url, a, b - 1)).buffer;
      out.set(AlignDSP.decodeMono(bytes, h, e - s), s - startFrame);
      return out;
    },
  };
}
// ---------- Drawing ----------

const resultsById = () => new Map((state.analysis?.results ?? []).map((r) => [r.trackId, r]));
const visibleTracks = () => state.choices.tracks.filter((t) => state.showAll || t.suggested || state.included.has(t.id));
const trackColor = (c) => (typeof c === 'number' ? `rgb(${(c >>> 16) & 255},${(c >>> 8) & 255},${c & 255})` : 'var(--dim)');
const nameOf = (id) => state.choices?.tracks.find((t) => t.id === id)?.name ?? '';

function renderReference() {
  const sel = $('reference');
  sel.innerHTML = '';
  for (const t of state.choices.tracks.filter((t) => state.included.has(t.id) || t.id === state.referenceId)) {
    const o = document.createElement('option');
    o.value = t.id;
    o.textContent = t.name;
    sel.appendChild(o);
  }
  if (state.referenceId) sel.value = state.referenceId;
}

/** The timing bar: a mark left of centre when early, right when late, full width at 3 ms. */
function timingBar(r) {
  const bar = document.createElement('div');
  bar.className = 'tbar';
  const i = document.createElement('i');
  const frac = Math.max(-1, Math.min(1, r.ms / 3));
  const w = Math.max(3, Math.abs(frac) * 41);
  i.style.width = `${w}px`;
  i.style.left = frac >= 0 ? '42px' : `${42 - w}px`;
  if (r.lag > 0) i.classList.add('late');
  bar.appendChild(i);
  bar.title = r.lag > 0 ? 'Late against the reference' : r.lag < 0 ? 'Early against the reference' : 'Lined up';
  return bar;
}

function renderRows() {
  const body = $('rows');
  body.innerHTML = '';
  const results = resultsById();
  for (const t of visibleTracks()) {
    const tr = document.createElement('tr');
    const isRef = t.id === state.referenceId;
    const inc = state.included.has(t.id) || isRef;
    const r = results.get(t.id);
    const sw = state.switches[t.id];
    tr.className = (inc ? '' : 'off ') + (state.selected === t.id ? 'sel' : '');
    tr.innerHTML = `<td><input type="checkbox"></td><td class="t"></td><td class="r ms"></td><td class="bar"></td><td class="r smp"></td>
      <td class="p"></td><td class="c"></td><td class="f"></td><td class="note"></td>`;
    const box = tr.querySelector('input');
    box.checked = inc;
    box.disabled = isRef || state.busy;
    box.onclick = (e) => e.stopPropagation();
    box.onchange = () => {
      if (box.checked) state.included.add(t.id); else state.included.delete(t.id);
      renderReference();
      renderRows();
    };
    const name = tr.querySelector('.t');
    name.innerHTML = '<div class="tname"><span class="sw"></span><span class="n"></span></div>';
    name.querySelector('.sw').style.background = trackColor(t.color);
    name.querySelector('.n').textContent = t.name;
    if (isRef) name.querySelector('.tname').insertAdjacentHTML('beforeend', '<span class="badge">REFERENCE</span>');

    const note = tr.querySelector('.note');
    if (isRef) {
      note.textContent = 'stays where it is';
    } else if (state.progress[t.id] === 'reading') {
      note.textContent = 'reading…';
    } else if (r?.error) {
      note.textContent = r.error;
      note.classList.add('err');
    } else if (r && inc) {
      const o = AddOnLogic.offsetText(r);
      tr.querySelector('.ms').innerHTML = `<span class="mono ${r.lag > 0 ? 'late' : ''}"></span>`;
      tr.querySelector('.ms span').textContent = o.ms;
      tr.querySelector('.bar').appendChild(timingBar(r));
      tr.querySelector('.smp').innerHTML = '<span class="mono dim"></span>';
      tr.querySelector('.smp span').textContent = o.samples;
      const c = tr.querySelector('.c');
      c.innerHTML = `<span class="conf ${r.confidence}"><b></b><b></b><b></b></span><span class="ctext">${r.confidence}</span>`;
      c.title = `${r.agree} of ${r.of} measurements agreed` + (r.spread ? `, within ${r.spread} samples.` : ' exactly.');

      if (sw) {
        const pol = document.createElement('button');
        pol.className = 'pol' + (sw.invert ? ' on' : '') + (sw.suggestInvert ? ' hint' : '');
        pol.textContent = 'Ø';
        pol.disabled = !sw.canFlip || state.busy || !!state.applied;
        pol.title = !sw.canFlip ? 'LUNA has no polarity switch on this track' : sw.suggestInvert ? 'Sounds flipped against the reference' : 'Polarity matches the reference';
        pol.onclick = (e) => { e.stopPropagation(); sw.invert = !sw.invert; renderRows(); drawHitView(); };
        tr.querySelector('.p').appendChild(pol);

        const fix = document.createElement('div');
        fix.className = 'switch';
        const lined = Math.abs(r.lag) < 0.5;
        for (const [label, on] of [['Align', true], ['Leave', false]]) {
          const b = document.createElement('button');
          b.textContent = label;
          b.className = (sw.align === on ? 'on' : '') + (on ? ' align' : '');
          b.disabled = state.busy || !!state.applied || lined;
          b.onclick = (e) => { e.stopPropagation(); sw.align = on; renderRows(); };
          fix.appendChild(b);
        }
        tr.querySelector('.f').appendChild(fix);
      }
      if (state.notes[t.id]) note.textContent = state.notes[t.id];
      else if (Math.abs(r.lag) < 0.5) note.textContent = 'already lined up';
      else if (t.room && !sw?.align) note.textContent = 'room mic: left late';
      else if (r.confidence === 'low' && !sw?.align) note.textContent = 'low confidence: check the hit view';
    }
    if (r && !r.error) tr.onclick = () => { state.selected = t.id; renderRows(); drawHitView(); };
    body.appendChild(tr);
  }
  renderButtons();
}

function renderButtons() {
  const ready = !!session && state.guiReady;
  $('analyse').disabled = !ready || state.busy || state.included.size === 0 || !state.referenceId;
  const toAlign = Object.values(state.switches).filter((s) => s.align).length;
  const toFlip = Object.values(state.switches).filter((s) => s.canFlip && s.invert !== s.invertNow).length;
  const anyChange = toAlign + toFlip > 0;
  $('align').disabled = !state.analysis || state.busy || !!state.applied || !anyChange;
  $('align').textContent = state.applied ? 'Aligned' : toAlign ? `Align ${toAlign} track${toAlign === 1 ? '' : 's'}` : toFlip ? 'Apply polarity' : 'Align';
  $('align').classList.toggle('primary', !!state.analysis && !state.applied && anyChange);
  $('analyse').classList.toggle('primary', !state.analysis || !!state.applied);
  $('alignAll').disabled = !state.analysis || state.busy || !!state.applied;
  $('before').disabled = !state.applied || state.applied.stale || state.busy;
  $('after').disabled = !state.applied || state.applied.stale || state.busy;
  $('before').classList.toggle('on', !!state.applied && state.showing === 'before');
  $('after').classList.toggle('on', !!state.applied && state.showing === 'after');
  $('reference').disabled = state.busy;
  $('showAll').textContent = state.showAll ? 'Suggested tracks only' : 'Show all tracks';
  setLed(state.busy ? 'busy' : session ? 'on' : '');
}

// ---------- Hit view ----------
// The reference's strongest hit in grey and the chosen track in red, each scaled to its own peak.
// "As recorded" is how they sit now (polarity as the track is set); "Aligned" shifts the track by
// its offset and applies the polarity switch, which is what Align will do.

function drawHitView() {
  const canvas = $('hv');
  const r = resultsById().get(state.selected);
  const p = r?.preview;
  $('hvEmpty').hidden = !!p;
  $('hvRaw').classList.toggle('on', state.hvMode === 'raw');
  $('hvFixed').classList.toggle('on', state.hvMode === 'fixed');
  $('hvRef').textContent = nameOf(state.referenceId) || 'reference';
  $('hvTrack').textContent = r ? r.name : 'track';
  if (r && !p) $('hvEmpty').textContent = 'No clear hit in the measured stretch for this track';
  $('hvSub').textContent = r ? (p ? `${(1000 * p.ref.length / p.sampleRate).toFixed(0)} ms around the reference's loudest hit` : '') : 'Select a track to see it against the reference';
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  if (!p) return;
  const sw = state.switches[r.trackId] ?? {};
  const fixed = state.hvMode === 'fixed';
  const len = p.ref.length;
  const shift = fixed ? Math.round(r.lag) : 0;
  const nowSign = (sw.invertNow ? -1 : 1) * (sw.refInvert ? -1 : 1);
  const sign = fixed ? (sw.invert ? -1 : 1) * (sw.refInvert ? -1 : 1) : nowSign;
  const track = new Float32Array(len);
  for (let i = 0; i < len; i++) track[i] = sign * (p.track[p.maxLag + i + shift] ?? 0);

  // Grid: a line every millisecond, the attack marked.
  const mid = h / 2;
  const ms = p.sampleRate / 1000;
  ctx.strokeStyle = '#1a1d20';
  ctx.lineWidth = 1;
  for (let i = 0; i < len; i += ms) { const x = Math.round((i / len) * w) + 0.5; ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke(); }
  ctx.strokeStyle = '#2a2f33';
  ctx.beginPath(); ctx.moveTo(0, mid + 0.5); ctx.lineTo(w, mid + 0.5); ctx.stroke();
  const ax = Math.round((p.pre / len) * w) + 0.5;
  ctx.strokeStyle = 'rgba(255,255,255,0.12)';
  ctx.setLineDash([3, 3]);
  ctx.beginPath(); ctx.moveTo(ax, 0); ctx.lineTo(ax, h); ctx.stroke();
  ctx.setLineDash([]);

  const trace = (x, color, width) => {
    let peak = 0;
    for (const v of x) peak = Math.max(peak, Math.abs(v));
    const g = peak > 0 ? (h * 0.42) / peak : 0;
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.lineJoin = 'round';
    ctx.beginPath();
    for (let i = 0; i < len; i++) {
      const X = (i / (len - 1)) * w;
      const Y = mid - x[i] * g;
      if (i) ctx.lineTo(X, Y); else ctx.moveTo(X, Y);
    }
    ctx.stroke();
  };
  trace(p.ref, 'rgba(195,204,209,0.85)', 1.4);
  trace(track, '#ff4b4b', 1.6);

  ctx.fillStyle = '#4d555b';
  ctx.font = '10px ShareTech, Menlo, monospace';
  for (let k = 0, i = 0; i < len; i += 5 * ms, k += 5) ctx.fillText(`${k - Math.round(p.pre / ms)} ms`, (i / len) * w + 3, h - 5);
}

function resetResults() {
  state.analysis = null;
  state.switches = {};
  state.progress = {};
  state.notes = {};
  state.applied = null;
  state.showing = 'after';
  state.selected = undefined;
  drawHitView();
}

// ---------- Actions ----------

async function analyse() {
  state.busy = true;
  resetResults();
  renderRows();
  const t0 = performance.now();
  setStatus('Reading the recorded files…');
  try {
    const trackIds = [...state.included].filter((id) => id !== state.referenceId);
    state.analysis = await AddOnLogic.analyse(session, {
      referenceId: state.referenceId,
      trackIds,
      reader: makeReader(),
      onProgress: (id, s) => { state.progress[id] = s; renderRows(); },
    });
    state.switches = await AddOnLogic.defaultChoices(session, state.referenceId, state.analysis.results);
    const first = state.analysis.results.find((r) => !r.error && r.preview);
    state.selected = first?.trackId;
    setStatus(`Measured ${trackIds.length} tracks in ${((performance.now() - t0) / 1000).toFixed(1)} s, each in 5 places where it plays loudest. + is late, − early. Check the switches, then Align.`);
  } catch (e) {
    setStatus(e.message ?? String(e), true);
  } finally {
    state.busy = false;
    renderRows();
    drawHitView();
  }
}

async function align() {
  state.busy = true;
  renderButtons();
  setStatus('Aligning…');
  try {
    const beforeUid = session.undoUid.value;
    const { undoUid, notes } = await AddOnLogic.apply(session, state.analysis.results, state.switches);
    state.applied = { undoUid, beforeUid };
    state.notes = notes;
    state.showing = 'after';
    const n = Object.keys(notes).length;
    setStatus(`Aligned ${n} track${n === 1 ? '' : 's'} as one undo step. Flip Before / After to compare, or Analyse again to check: aligned tracks read 0.`);
  } catch (e) {
    setStatus(`Nothing changed: ${e.message ?? e}`, true);
  } finally {
    state.busy = false;
    renderRows();
  }
}

// Before / After rides LUNA's undo: only while our step is the newest one.
async function show(which) {
  if (!state.applied || state.showing === which) return;
  const expected = which === 'before' ? state.applied.undoUid : state.applied.beforeUid;
  if (session.undoUid.value !== expected) {
    setStatus("There's been another edit since aligning, so Before / After is off. Cmd+Z still works.", true);
    state.applied = { ...state.applied, stale: true };
    renderButtons();
    return;
  }
  state.busy = true;
  renderButtons();
  try {
    if (which === 'before') await session.undo(); else await session.redo();
    state.showing = which;
    setStatus(which === 'before' ? 'Hearing the kit as it was.' : 'Hearing the aligned kit.');
  } catch (e) {
    setStatus(e.message ?? String(e), true);
  } finally {
    state.busy = false;
    renderButtons();
  }
}

// ---------- Session ----------

async function bindSession() {
  release();
  resetResults();
  session = luna.sessions.current();
  if (!session) {
    $('sessionName').textContent = 'no session';
    setStatus('Open a session to align.');
    $('rows').innerHTML = '';
    renderButtons();
    return;
  }
  await session.ready();
  await session.loadSources();
  $('sessionName').textContent = session.name.value ?? '';
  const build = () => {
    if (state.busy) return;
    state.choices = AddOnLogic.trackChoices(session);
    const ids = new Set(state.choices.tracks.map((t) => t.id));
    if (!state.referenceId || !ids.has(state.referenceId)) state.referenceId = state.choices.referenceId;
    if (state.included.size === 0 || [...state.included].some((id) => !ids.has(id))) {
      state.included = new Set(state.choices.tracks.filter((t) => t.suggested).map((t) => t.id));
    }
    renderReference();
    renderRows();
  };
  build();
  keep(session.tracks.onChange(build));
}

async function connect() {
  for (;;) {
    try {
      luna = await Luna.connect();
      break;
    } catch (e) {
      $('sessionName').textContent = e instanceof Luna.NotRunning ? 'waiting for LUNA…' : 'not connected';
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  Luna.bindShortcuts(luna);
  state.guiReady = await luna.gui.available();
  await luna.sessions.ready();
  luna.sessions.focused.onChange(bindSession);
  luna.sessions.items.onChange(bindSession);
  luna.status.onChange(() => { if (luna.status.value === 'disconnected') { $('sessionName').textContent = 'reconnecting…'; setLed(''); } });
  await bindSession();
  if (!state.guiReady) setStatus('Open this inside LUNA: the recorded files are read through LUNA.', true);
}

$('analyse').onclick = analyse;
$('align').onclick = align;
$('before').onclick = () => show('before');
$('after').onclick = () => show('after');
$('alignAll').onclick = () => {
  for (const [id, s] of Object.entries(state.switches)) {
    const r = resultsById().get(id);
    if (r && !r.error && Math.abs(r.lag) >= 0.5) s.align = true;
  }
  setStatus('Every measured track is set to Align, low confidence and rooms included. Check the hit view before you Align.');
  renderRows();
};
$('reference').onchange = () => {
  state.referenceId = $('reference').value;
  state.included.add(state.referenceId);
  resetResults();
  renderRows();
};
$('showAll').onclick = () => { state.showAll = !state.showAll; renderRows(); };
$('hvRaw').onclick = () => { state.hvMode = 'raw'; drawHitView(); };
$('hvFixed').onclick = () => { state.hvMode = 'fixed'; drawHitView(); };
new ResizeObserver(() => drawHitView()).observe($('hv'));

connect();
