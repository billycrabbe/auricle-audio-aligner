// auricle Drum Aligner: the page. Connects to LUNA, follows the focused session, reads the
// recorded files through LUNA, and draws what logic.js works out.

const ADD_ON_ID = 'com.auricleaudio.drum-aligner';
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
  analysis: null, // { windows, results }
  switches: {}, // trackId -> { align, invert, invertNow, canFlip, suggestInvert }
  progress: {}, // trackId -> 'reading' | 'done'
  notes: {},
  busy: false,
  applied: null, // { undoUid, beforeUid } once aligned
  showing: 'after',
};

function setStatus(text, err = false) {
  $('status').textContent = text;
  $('status').classList.toggle('err', err);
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

const visibleTracks = () => state.choices.tracks.filter((t) => state.showAll || t.drum || state.included.has(t.id));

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

function renderRows() {
  const body = $('rows');
  body.innerHTML = '';
  const results = new Map((state.analysis?.results ?? []).map((r) => [r.trackId, r]));
  for (const t of visibleTracks()) {
    const tr = document.createElement('tr');
    const isRef = t.id === state.referenceId;
    const inc = state.included.has(t.id);
    const r = results.get(t.id);
    const sw = state.switches[t.id];
    tr.className = (isRef ? 'ref ' : '') + (inc ? '' : 'off');
    tr.innerHTML = `<td><input type="checkbox"></td><td class="track"></td><td class="num ms"></td><td class="num smp"></td>
      <td class="c"></td><td class="p"></td><td class="f"></td><td class="note"></td>`;
    const box = tr.querySelector('input');
    box.checked = inc || isRef;
    box.disabled = isRef || state.busy;
    box.onchange = () => {
      if (box.checked) state.included.add(t.id); else state.included.delete(t.id);
      renderReference();
      renderRows();
    };
    const name = tr.querySelector('.track');
    name.textContent = t.name;
    if (isRef) name.insertAdjacentHTML('beforeend', '<span class="tag">REFERENCE</span>');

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
      const ms = tr.querySelector('.ms');
      ms.textContent = o.ms;
      ms.classList.toggle('late', r.lag > 0);
      tr.querySelector('.smp').textContent = o.samples;
      tr.querySelector('.c').innerHTML = `<span class="conf"><span class="dot ${r.confidence}"></span>${r.confidence}</span>`;
      tr.querySelector('.c').title = `${r.agree} of ${r.of} measurements agreed` + (r.spread ? `, within ${r.spread} samples.` : ' exactly.');

      if (sw) {
        const pol = document.createElement('button');
        pol.className = 'pol' + (sw.invert ? ' on' : '') + (sw.suggestInvert ? ' suggest' : '');
        pol.textContent = 'Ø';
        pol.disabled = !sw.canFlip || state.busy || !!state.applied;
        pol.title = !sw.canFlip ? 'LUNA has no polarity switch on this track' : sw.suggestInvert ? 'Sounds flipped against the reference' : 'Polarity matches the reference';
        pol.onclick = () => { sw.invert = !sw.invert; renderRows(); };
        tr.querySelector('.p').appendChild(pol);

        const fix = document.createElement('button');
        fix.textContent = sw.align ? 'Align' : 'Leave';
        fix.className = sw.align ? 'on' : '';
        fix.disabled = state.busy || !!state.applied || Math.abs(r.lag) < 0.5;
        fix.title = t.room ? 'Room mics are usually left late on purpose' : '';
        fix.onclick = () => { sw.align = !sw.align; renderRows(); };
        tr.querySelector('.f').appendChild(fix);
      }
      if (state.notes[t.id]) note.textContent = state.notes[t.id];
      else if (Math.abs(r.lag) < 0.5) note.textContent = 'already lined up';
      else if (t.room && !sw?.align) note.textContent = 'room mic: left late';
      else if (r.confidence === 'low') note.textContent = 'not sure: check by ear';
    }
    body.appendChild(tr);
  }
  renderButtons();
}

function renderButtons() {
  const ready = !!session && state.guiReady;
  $('analyse').disabled = !ready || state.busy || state.included.size === 0 || !state.referenceId;
  const anyChange = Object.entries(state.switches).some(([, s]) => s.align || s.invert !== s.invertNow);
  $('align').disabled = !state.analysis || state.busy || !!state.applied || !anyChange;
  $('align').classList.toggle('primary', !!state.analysis && !state.applied && anyChange);
  $('analyse').classList.toggle('primary', !state.analysis || !!state.applied);
  $('before').disabled = !state.applied || state.busy;
  $('after').disabled = !state.applied || state.busy;
  $('before').classList.toggle('on', !!state.applied && state.showing === 'before');
  $('after').classList.toggle('on', !!state.applied && state.showing === 'after');
  $('reference').disabled = state.busy;
  $('showAll').textContent = state.showAll ? 'Drum tracks only' : 'Show all tracks';
}

function resetResults() {
  state.analysis = null;
  state.switches = {};
  state.progress = {};
  state.notes = {};
  state.applied = null;
  state.showing = 'after';
}

// ---------- Actions ----------

async function analyse() {
  state.busy = true;
  resetResults();
  renderRows();
  const t0 = performance.now();
  setStatus('reading the recorded files…');
  try {
    const trackIds = [...state.included].filter((id) => id !== state.referenceId);
    state.analysis = await AddOnLogic.analyse(session, {
      referenceId: state.referenceId,
      trackIds,
      reader: makeReader(),
      onProgress: (id, s) => { state.progress[id] = s; renderRows(); },
    });
    state.switches = await AddOnLogic.defaultChoices(session, state.referenceId, state.analysis.results);
    setStatus(`measured ${trackIds.length} tracks in ${((performance.now() - t0) / 1000).toFixed(1)} s`);
    $('help').textContent = 'Each track is measured in 5 places where it plays loudest. + means late, − early, in samples to a tenth. Check the switches, then Align.';
  } catch (e) {
    setStatus(e.message ?? String(e), true);
  } finally {
    state.busy = false;
    renderRows();
  }
}

async function align() {
  state.busy = true;
  renderButtons();
  setStatus('aligning…');
  try {
    const beforeUid = session.undoUid.value;
    const { undoUid, notes } = await AddOnLogic.apply(session, state.analysis.results, state.switches);
    state.applied = { undoUid, beforeUid };
    state.notes = notes;
    state.showing = 'after';
    const n = Object.keys(notes).length;
    setStatus(`aligned ${n} track${n === 1 ? '' : 's'}: one undo step`);
    $('help').textContent = 'Done. Flip Before / After to hear the difference, or Cmd+Z to undo the lot. Analyse again to check: aligned tracks read 0.';
  } catch (e) {
    setStatus(`nothing changed: ${e.message ?? e}`, true);
  } finally {
    state.busy = false;
    renderRows();
  }
}

// Before / After rides LUNA's undo: only while our step is the newest one.
async function show(which) {
  if (!state.applied || state.showing === which) return;
  const now = session.undoUid.value;
  const expected = which === 'before' ? state.applied.undoUid : state.applied.beforeUid;
  if (now !== expected) {
    setStatus("there's been another edit since aligning, so Before / After is off. Cmd+Z still works.", true);
    state.applied = { ...state.applied, stale: true };
    $('before').disabled = $('after').disabled = true;
    return;
  }
  state.busy = true;
  renderButtons();
  try {
    if (which === 'before') await session.undo(); else await session.redo();
    state.showing = which;
    setStatus(which === 'before' ? 'hearing the kit as it was' : 'hearing the aligned kit');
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
    setStatus('open a session with drums');
    $('rows').innerHTML = '';
    renderButtons();
    return;
  }
  await session.ready();
  await session.loadSources();
  setStatus(session.name.value ?? '');
  const build = () => {
    if (state.busy) return;
    state.choices = AddOnLogic.trackChoices(session);
    const ids = new Set(state.choices.tracks.map((t) => t.id));
    if (!state.referenceId || !ids.has(state.referenceId)) state.referenceId = state.choices.referenceId;
    if (state.included.size === 0 || [...state.included].some((id) => !ids.has(id))) {
      state.included = new Set(state.choices.tracks.filter((t) => t.drum).map((t) => t.id));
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
      setStatus(e instanceof Luna.NotRunning ? 'waiting for LUNA…' : e.message, true);
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  Luna.bindShortcuts(luna);
  state.guiReady = await luna.gui.available();
  if (!state.guiReady) setStatus('open this inside LUNA: the recorded files are read through LUNA', true);
  await luna.sessions.ready();
  luna.sessions.focused.onChange(bindSession);
  luna.sessions.items.onChange(bindSession);
  luna.status.onChange(() => { if (luna.status.value === 'disconnected') setStatus('reconnecting…'); });
  await bindSession();
  if (!state.guiReady) setStatus('open this inside LUNA: the recorded files are read through LUNA', true);
}

$('analyse').onclick = analyse;
$('align').onclick = align;
$('before').onclick = () => show('before');
$('after').onclick = () => show('after');
$('reference').onchange = () => {
  state.referenceId = $('reference').value;
  state.included.add(state.referenceId);
  resetResults();
  renderRows();
};
$('showAll').onclick = () => { state.showAll = !state.showAll; renderRows(); };

connect();
