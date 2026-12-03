/* 허머앤서머 · Hummer & Summer — app shell */
import {
  MAJOR_KEYS, MINOR_KEYS, DURATIONS, fifthsFor, midiToPitchClass, measureTicks,
  tonicReferenceMidi, referenceLabel
} from './theory.js';
import {
  createProject, keyTextKo, summarize, autoOctaveShift, soundingMidi
} from './project.js';
import { Editor } from './editor.js';
import { renderScore, setPlaying, clearPlaying, layoutScore } from './notation.js';
import { synthHumWav, encodeWav, chooseTonicMidi, wavFromAudio } from './pitch.js';
import { analyzeHumAI } from './basic-pitch-engine.js';
import {
  requantizeNotes, hasRaw, clampOffset, offsetLabel, startSteps, currentLyrics, beatTicks, rawEventsFrom
} from './reflow.js';
import { estimateBpm } from './quantize.js';
import { ScorePlayer, TONES } from './player.js';
import { Recorder } from './recorder.js';
import * as store from './storage.js';
import { buildMidi, buildMusicXML, buildProjectJSON, parseProjectJSON, safeFilename } from './export.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const TARGET_NAMES = {
  0: ['C'], 1: ['C#', 'Db'], 2: ['D'], 3: ['D#', 'Eb'], 4: ['E'], 5: ['F'],
  6: ['F#', 'Gb'], 7: ['G'], 8: ['G#', 'Ab'], 9: ['A'], 10: ['A#', 'Bb'], 11: ['B']
};

const state = {
  showLabels: true,
  labelMode: 'solfege',
  printHideLabels: false,
  tone: 'piano',
  speed: 1,
  metronome: true,
  compare: 'score',
  audioBuffer: null,
  audioBlob: null,
  playing: false,
  busy: false,
  saveTimer: null,
  lastNoteId: null,
  recordCountdown: null,
  recordClick: false,
  meter: '4/4',
  refOctave: 4,
  lastReferenceMidi: null,
  refTimer: 0,
  lastAnalysis: null,
  // Set once the user picks a tempo themselves; a new take then keeps it.
  bpmManual: false
};

const editor = new Editor(createProject());
const player = new ScorePlayer();
const recorder = new Recorder();

let scoreArea = null;
let resizeTimer = 0;

/* --------------------------------- boot --------------------------------- */

function boot() {
  buildKeyOptions();
  createScoreArea();
  bindHeader();
  bindTabs();
  bindTransport();
  bindSoundPanel();
  bindReference();
  bindEditPanel();
  bindExportPanel();
  bindKeyboard();
  editor.onChange((project, reason) => {
    if (reason === 'lyric') {
      updateSheetMeta();
      updateLyricInSvg();
      scheduleSave();
      return;
    }
    render();
    scheduleSave();
  });
  updateAll();
  loadLastProject();
  registerServiceWorker();
  observeResize();
  const params = new URLSearchParams(location.search);
  if (params.get('action') === 'record') {
    switchTab('sound');
    setTimeout(() => toast('마이크 버튼을 눌러 허밍을 시작하세요'), 400);
  }
}

function createScoreArea() {
  const host = $('#score-host');
  scoreArea = document.createElement('div');
  scoreArea.className = 'score-area';
  scoreArea.id = 'score-area';
  host.insertBefore(scoreArea, $('#empty-state'));
}

function buildKeyOptions() {
  const select = $('#key-select');
  const major = MAJOR_KEYS.filter(([, f]) => f >= -5 && f <= 5);
  const minor = MINOR_KEYS.filter(([, f]) => f >= -5 && f <= 5);
  select.innerHTML = '';
  const g1 = document.createElement('optgroup');
  g1.label = '장조';
  major.forEach(([name]) => {
    const o = document.createElement('option');
    o.value = name + '|major';
    o.textContent = name + ' major';
    g1.appendChild(o);
  });
  const g2 = document.createElement('optgroup');
  g2.label = '단조';
  minor.forEach(([name]) => {
    const o = document.createElement('option');
    o.value = name + '|minor';
    o.textContent = name + ' minor';
    g2.appendChild(o);
  });
  select.append(g1, g2);
}

/* ------------------------------- rendering ------------------------------- */

function render() {
  const p = editor.project;
  $('#song-title').value = p.title || '';
  $('#sheet-title').textContent = p.title || '제목 없는 곡';
  const notes = p.notes.filter(n => !n.rest);
  $('#sheet-meta').textContent = `${keyTextKo(p)} · ${p.timeSig} · ♩=${p.bpm}${notes.length ? ' · 음표 ' + notes.length + '개' : ''}`;
  $('#credit-lyricist').hidden = !p.lyricist;
  $('#credit-composer').hidden = !p.composer;
  $('#credit-lyricist').textContent = p.lyricist ? `작사 ${p.lyricist}` : '';
  $('#credit-composer').textContent = p.composer ? `작곡 ${p.composer}` : '';
  $('#sheet-stats').textContent = notes.length
    ? `음표 ${notes.length}개 · 가사 ${notes.filter(n => n.lyric).length}개${state.audioBuffer ? ' · 원본 녹음 있음' : ''}`
    : '음표 0개';

  $('#bpm-input').value = p.bpm;
  $('#timesig-select').value = p.timeSig;
  $('#transport-bpm').textContent = `${p.bpm} BPM`;
  const keyValue = `${p.tonic}|${p.mode}`;
  const keySelect = $('#key-select');
  if (!Array.from(keySelect.options).some(o => o.value === keyValue)) {
    const option = document.createElement('option');
    option.value = keyValue;
    option.textContent = `${p.tonic} ${p.mode}`;
    keySelect.appendChild(option);
  }
  keySelect.value = keyValue;
  $('#mode-select').value = p.mode;
  $('#octave-value').textContent = p.octaveShift > 0 ? `+${p.octaveShift}` : String(p.octaveShift || 0);
  $('#credit-lyricist-input').value = p.lyricist || '';
  $('#credit-composer-input').value = p.composer || '';

  updateReference();
  $('#grid-seg').querySelectorAll('button').forEach(b => b.classList.toggle('active', b.dataset.grid === p.grid));
  $('#strength-seg').querySelectorAll('button').forEach(b => b.classList.toggle('active', Number(b.dataset.strength) === Number(p.quantStrength)));
  const gridLabel = p.grid === '1/4' ? '4분' : p.grid === '1/8' ? '8분' : '16분';
  $('#grid-hint').textContent = `${gridLabel} 음표 기준`;

  renderScoreArea();
  renderSelection();
  updateStartControls();
  updateTransportAvailability();
}

function updateSheetMeta() {
  const p = editor.project;
  const notes = p.notes.filter(n => !n.rest);
  $('#sheet-meta').textContent = `${keyTextKo(p)} · ${p.timeSig} · ♩=${p.bpm}${notes.length ? ' · 음표 ' + notes.length + '개' : ''}`;
  $('#sheet-stats').textContent = notes.length
    ? `음표 ${notes.length}개 · 가사 ${notes.filter(n => n.lyric).length}개${state.audioBuffer ? ' · 원본 녹음 있음' : ''}`
    : '음표 0개';
}

function updateLyricInSvg() {
  const note = editor.selected;
  if (!note || !editor._svg) return;
  const group = editor._svg.querySelector(`[data-note-id="${note.id}"]`);
  if (!group) return;
  let text = group.querySelector('text.lyric');
  if (!text) {
    const layout = editor._layout;
    const s = layout.space;
    const hit = group.querySelector('.note-hit');
    const staff = group.closest('.system') && group.closest('.system').querySelector('.staff-line');
    if (!hit || !staff) return;
    const x = +hit.getAttribute('x') + +hit.getAttribute('width') / 2;
    const y0 = +staff.getAttribute('y1');
    const y = y0 + 4 * s + 2.85 * s;
    text = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    text.setAttribute('class', 'lyric');
    text.setAttribute('text-anchor', 'middle');
    text.setAttribute('font-size', String(Math.max(10, 1.35 * s)));
    text.setAttribute('fill', 'currentColor');
    text.setAttribute('x', String(x));
    text.setAttribute('y', String(y));
    group.appendChild(text);
  }
  text.textContent = note.lyric || '';
}

function renderScoreArea() {
  const p = editor.project;
  const hasNotes = p.notes.some(n => !n.rest);
  const empty = $('#empty-state');
  if (scoreArea) scoreArea.style.display = hasNotes ? '' : 'none';
  if (empty) empty.style.display = hasNotes ? 'none' : '';
  if (!hasNotes) {
    if (scoreArea) scoreArea.innerHTML = '';
    return;
  }
  const width = Math.max(280, scoreArea.clientWidth || $('#score-host').clientWidth || 600);
  const space = width < 400 ? 7.6 : width < 520 ? 8.8 : width < 680 ? 10.2 : width < 820 ? 11.6 : 12.6;
  const result = renderScore(p, scoreArea, {
    width: width - 2,
    space,
    showLabels: state.showLabels,
    labelMode: state.labelMode,
    selectedId: editor.selectedId,
    onNoteClick: (note) => onNoteClick(note)
  });
  editor._svg = result.svg;
  editor._layout = result.layout;
  drawPlayhead();
}

function drawPlayhead() {
  // selected note stays highlighted after re-render
  if (editor._svg && editor.selectedId) {
    const node = editor._svg.querySelector(`[data-note-id="${editor.selectedId}"]`);
    if (node) node.classList.add('is-selected');
  }
}

function renderSelection() {
  const note = editor.selected;
  const empty = $('#selection-empty');
  const info = $('#selection-info');
  if (!note) {
    empty.hidden = false;
    info.hidden = true;
    $('#lyric-input').value = '';
    return;
  }
  empty.hidden = true;
  info.hidden = false;
  const notes = editor.project.notes.filter(n => !n.rest);
  const idx = notes.indexOf(note);
  $('#sel-index').textContent = String(idx >= 0 ? idx + 1 : '–');
  const midi = soundingMidi(editor.project, note);
  const name = NOTE_NAMES[((midi % 12) + 12) % 12] + (Math.floor(midi / 12) - 1);
  $('#sel-note').textContent = note.rest ? '쉼표' : `${name} · ${Math.round(midi)}`;
  const d = DURATIONS.find(x => x.ticks === note.dur);
  $('#sel-dur').textContent = note.rest
    ? `쉼표 · ${d ? d.label : note.dur + '틱'}`
    : (d ? d.label : `${note.dur}틱`);
  $('#sel-lyric').textContent = note.lyric || '';
  $('#lyric-input').value = note.lyric || '';
  $$('#edit-panel .pad, .edit-grid .pad').forEach(b => { b.disabled = false; });
}

function updateTransportAvailability() {
  const has = editor.project.notes.some(n => !n.rest);
  $('#btn-play').disabled = !has;
  $('#btn-play').style.opacity = has ? '' : '.45';
  const total = has ? editor.project.notes.reduce((a, n) => a + n.dur, 0) : 0;
  const sec = total / 48 * 60 / editor.project.bpm;
  $('#transport-time').textContent = `0:00 / ${formatTime(sec)}`;
  $('#progress-fill').style.width = '0%';
}

function formatTime(sec) {
  const s = Math.max(0, Math.round(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/* ------------------------------- header ------------------------------- */

function bindHeader() {
  $('#song-title').addEventListener('input', (e) => {
    editor.project.title = e.target.value;
    $('#sheet-title').textContent = e.target.value || '제목 없는 곡';
    scheduleSave();
  });
  $('#btn-new').addEventListener('click', () => newSong());
  $('#btn-library').addEventListener('click', () => { switchTab('export'); openLibrary(); });
  $('#btn-export-top').addEventListener('click', () => switchTab('export'));
}

function newSong() {
  if (editor.project.notes.some(n => !n.rest)) {
    if (!confirm('새 곡을 시작할까요? 현재 곡은 자동 저장되어 있습니다.')) return;
  }
  player.stop();
  editor.setProject(createProject());
  state.audioBuffer = null;
  state.audioBlob = null;
  state.showLabels = true;
  $('#labels-check').checked = true;
  updateAll();
  toast('새 곡을 시작했습니다');
}

function updateAll() {
  render();
  $('#labels-check').checked = state.showLabels;
  $('#label-mode-seg').querySelectorAll('button').forEach(b => b.classList.toggle('active', b.dataset.mode === state.labelMode));
  $('#print-labels-check').checked = state.printHideLabels;
  $('#btn-metronome').classList.toggle('on', state.metronome);
  $('#btn-tone').textContent = TONES[state.tone].label;
  $('#speed-seg').querySelectorAll('button').forEach(b => b.classList.toggle('active', Number(b.dataset.speed) === state.speed));
  $('#compare-seg').querySelectorAll('button').forEach(b => b.classList.toggle('active', b.dataset.compare === state.compare));
  $('#record-click-check').checked = state.recordClick;
}

/* ------------------------------- tabs ------------------------------- */

function switchTab(name) {
  $$('.tab').forEach(t => {
    const on = t.dataset.tab === name;
    t.classList.toggle('active', on);
    t.setAttribute('aria-selected', String(on));
  });
  $$('.panel').forEach(p => { p.hidden = p.dataset.panel !== name; });
}

function bindTabs() {
  $$('.tab').forEach(t => t.addEventListener('click', () => switchTab(t.dataset.tab)));
}

/* ------------------------------- transport ------------------------------- */

function bindTransport() {
  $('#btn-play').addEventListener('click', () => {
    if (state.playing) stopPlayback();
    else startPlayback();
  });
  $('#btn-stop').addEventListener('click', stopPlayback);
  $('#btn-metronome').addEventListener('click', () => {
    state.metronome = !state.metronome;
    $('#btn-metronome').classList.toggle('on', state.metronome);
    $('#metronome-check').checked = state.metronome;
    if (state.playing) { stopPlayback(); startPlayback(); }
  });
  $('#bpm-minus').addEventListener('click', () => { state.bpmManual = true; editor.setBpm(editor.project.bpm - 4); maybeReflow('BPM'); });
  $('#bpm-plus').addEventListener('click', () => { state.bpmManual = true; editor.setBpm(editor.project.bpm + 4); maybeReflow('BPM'); });
  $('#speed-seg').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    state.speed = Number(b.dataset.speed);
    $$('#speed-seg button').forEach(x => x.classList.toggle('active', x === b));
    if (state.playing) { stopPlayback(); startPlayback(); }
  });
  $('#compare-seg').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.compare !== 'score' && !state.audioBuffer) {
      toast('원본 녹음이 없습니다. 먼저 허밍을 녹음하거나 파일을 불러오세요.');
      return;
    }
    state.compare = b.dataset.compare;
    $$('#compare-seg button').forEach(x => x.classList.toggle('active', x === b));
    if (state.playing) { stopPlayback(); startPlayback(); }
  });
  $('#btn-tone').addEventListener('click', () => {
    state.tone = state.tone === 'piano' ? 'electric' : 'piano';
    $('#btn-tone').textContent = TONES[state.tone].label;
    player.audition(soundingMidi(editor.project, editor.selected || { relSemi: 0 }), { tone: state.tone });
  });
  $('#progress').addEventListener('click', (e) => {
    if (!editor.project.notes.length) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const totalTicks = editor.project.notes.reduce((a, n) => a + n.dur, 0);
    const tick = ratio * totalTicks;
    let acc = 0;
    let index = 0;
    for (let i = 0; i < editor.project.notes.length; i++) {
      if (acc + editor.project.notes[i].dur > tick) { index = i; break; }
      acc += editor.project.notes[i].dur;
    }
    startPlayback({ fromIndex: index });
  });
}

function startPlayback({ fromIndex = 0 } = {}) {
  const p = editor.project;
  if (!p.notes.some(n => !n.rest)) return;
  state.playing = true;
  $('#btn-play').classList.add('playing');
  player.play(p, {
    fromIndex,
    speed: state.speed,
    metronome: state.metronome,
    tone: state.tone,
    audioBuffer: state.audioBuffer,
    audioMode: state.compare,
    onNote: (current, events, elapsed) => {
      const svg = editor._svg;
      if (!svg) return;
      if (state.lastNoteId && (!current || current.id !== state.lastNoteId)) {
        setPlaying(svg, state.lastNoteId, false);
      }
      if (current) {
        setPlaying(svg, current.id, true);
        state.lastNoteId = current.id;
        const total = player.total || 1;
        $('#progress-fill').style.width = `${Math.min(100, (elapsed / total) * 100)}%`;
        $('#transport-time').textContent = `${formatTime(elapsed)} / ${formatTime(total)}`;
      }
    },
    onEnd: () => {
      state.playing = false;
      $('#btn-play').classList.remove('playing');
      if (editor._svg) clearPlaying(editor._svg);
      $('#progress-fill').style.width = '0%';
      const total = p.notes.reduce((a, n) => a + n.dur, 0) / 48 * 60 / p.bpm;
      $('#transport-time').textContent = `0:00 / ${formatTime(total)}`;
    }
  });
}

function stopPlayback() {
  player.stop();
  state.playing = false;
  $('#btn-play').classList.remove('playing');
  if (editor._svg) clearPlaying(editor._svg);
}

/* ------------------------------- sound panel ------------------------------- */

function bindSoundPanel() {
  $('#btn-record').addEventListener('click', () => { switchTab('sound'); $('#record-btn').click(); });
  $('#btn-empty-record').addEventListener('click', () => { switchTab('sound'); setTimeout(() => $('#record-btn').click(), 220); });
  $('#btn-sample').addEventListener('click', loadSample);
  $('#btn-empty-sample').addEventListener('click', loadSample);
  $('#btn-file').addEventListener('click', () => $('#file-input').click());
  $('#file-input').addEventListener('change', handleFile);
  $('#record-btn').addEventListener('click', toggleRecording);
  $('#record-click-check').addEventListener('change', (e) => { state.recordClick = e.target.checked; });
  $('#bpm-input').addEventListener('change', (e) => {
    state.bpmManual = true;
    editor.setBpm(Number(e.target.value));
    maybeReflow('BPM');
  });
  $('#bpm-fit').addEventListener('click', fitTempoToRecording);
  $('#timesig-select').addEventListener('change', (e) => { editor.setTimeSig(e.target.value); maybeReflow('박자'); });
  $('#grid-seg').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    editor.project.grid = b.dataset.grid;
    render();
    scheduleSave();
    maybeReflow('보정 단위');
  });
  $('#strength-seg').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    editor.project.quantStrength = Number(b.dataset.strength);
    render();
    scheduleSave();
    maybeReflow('보정 강도');
  });
  $('#start-steps').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b || b.disabled) return;
    applyStartOffset(Number(b.dataset.offset));
  });
  $('#btn-start-here').addEventListener('click', makeStartAtSelection);
  $('#key-select').addEventListener('change', (e) => {
    const [tonic, mode] = e.target.value.split('|');
    editor.setKey(tonic, mode);
  });
  $('#mode-select').addEventListener('change', (e) => {
    editor.setKey(editor.project.tonic, e.target.value);
  });
  $('#btn-tonic-note').addEventListener('click', () => {
    if (!editor.selected || editor.selected.rest) { toast('먼저 악보에서 기준으로 삼을 음표를 선택하세요'); return; }
    if (editor.makeTonic()) toast('선택한 음을 ‘도’로 맞췄습니다');
  });
  $('#oct-down').addEventListener('click', () => editor.setOctave(-1));
  $('#oct-up').addEventListener('click', () => editor.setOctave(1));
  $('#oct-auto').addEventListener('click', () => { editor.autoOctave(); toast('보기 좋은 옥타브로 맞췄습니다'); });

  // tap tempo
  let taps = [];
  $('#tap-tempo').addEventListener('click', () => {
    const now = performance.now();
    taps = taps.filter(t => now - t < 2600);
    taps.push(now);
    if (taps.length >= 2) {
      const diffs = [];
      for (let i = 1; i < taps.length; i++) diffs.push(taps[i] - taps[i - 1]);
      const avg = diffs.reduce((a, b) => a + b, 0) / diffs.length;
      const bpm = Math.max(40, Math.min(220, Math.round(60000 / avg)));
      state.bpmManual = true;
      editor.setBpm(bpm);
      maybeReflow('탭 템포');
      $('#tap-tempo').textContent = `${taps.length}회`;
      clearTimeout(state.tapTimer);
      state.tapTimer = setTimeout(() => { $('#tap-tempo').textContent = '탭'; taps = []; }, 2200);
    }
  });
}

async function toggleRecording() {
  if (state.busy) return;
  const btn = $('#record-btn');
  if (btn.classList.contains('recording')) {
    btn.classList.remove('recording');
    resetBeatIndicator();
    $('#record-hint').textContent = '분석하는 중…';
    $('#monitor-state').textContent = '분석 중';
    try {
      const result = await recorder.stop();
      $('#monitor').classList.remove('listening');
      $('#level-fill').style.width = '0%';
      $('#monitor-note').textContent = '—';
      if (!result || !result.buffer) throw new Error('녹음을 읽지 못했습니다. 다시 시도해 주세요.');
      state.audioBlob = result.blob;
      state.audioBuffer = result.buffer;
      if (result.duration < 0.6) throw new Error('녹음이 너무 짧습니다. 조금 더 길게 허밍해 주세요.');
      await analyzeAudio(result.buffer, '녹음');
    } catch (err) {
      setBusy(false);
      $('#record-hint').textContent = err.message || '녹음에 실패했습니다';
      toast(err.message || '녹음에 실패했습니다');
      $('#monitor-state').textContent = '대기 중';
    }
    return;
  }
  stopPlayback();
  try {
    btn.classList.add('recording');
    $('#monitor').classList.add('listening');
    $('#monitor-state').textContent = '카운트인';
    $('#record-hint').textContent = '카운트인…';
    const bpm = editor.project.bpm;
    const timeSig = editor.project.timeSig;
    const countIn = Number($('#countin-select').value);
    await recorder.start({
      bpm,
      timeSig,
      countIn: state.metronome ? countIn : 0,
      metronome: $('#metronome-check').checked,
      // Default off: the click is a count-in cue, not a track in the take.
      clickDuringRecording: state.recordClick
    });
    if (!state.metronome || countIn === 0) {
      $('#record-hint').textContent = '녹음 중 · 멜로디를 허밍하세요';
      $('#monitor-state').textContent = '녹음 중';
    }
    recorder.onLevel = (v) => { $('#level-fill').style.width = `${Math.round(v * 100)}%`; };
    recorder.onBeat = (info) => updateBeatIndicator(info);
    recorder.onPitch = (info) => {
      if (!info) { $('#monitor-note').textContent = '—'; $('#monitor-state').textContent = '듣는 중'; return; }
      $('#monitor-note').textContent = info.name;
      $('#monitor-state').textContent = `${info.cents > 0 ? '+' : ''}${info.cents} cent`;
      const needle = $('#cents-needle');
      needle.style.left = `${50 + Math.max(-50, Math.min(50, info.cents))}%`;
    };
    recorder.onCount = (left, total) => {
      if (left > 0) {
        $('#record-hint').textContent = `${left} · ${total}`;
        $('#monitor-state').textContent = '카운트인';
      } else if (left === 0 && total > 0) {
        $('#record-hint').textContent = '녹음 중 · 멜로디를 허밍하세요';
        $('#monitor-state').textContent = '녹음 중';
      }
    };
  } catch (err) {
    btn.classList.remove('recording');
    $('#monitor').classList.remove('listening');
    resetBeatIndicator();
    const msg = err.name === 'NotAllowedError'
      ? '마이크 권한이 필요합니다. 브라우저 주소창에서 마이크를 허용해 주세요.'
      : (err.name === 'NotFoundError' ? '마이크를 찾지 못했습니다.' : (err.message || '마이크를 열 수 없습니다'));
    $('#record-hint').textContent = msg;
    toast(msg);
  }
}

/**
 * Visual metronome: the in-bar beat number plus one dot per beat (the downbeat
 * is larger). It keeps time while the take is recorded, when the click is off.
 */
function updateBeatIndicator(info) {
  const box = $('#beat-visual');
  if (!box) return;
  if (!info) { resetBeatIndicator(); return; }
  box.classList.add('on');
  box.classList.toggle('accent', !!info.accent);
  const beats = info.beatsPerBar || 4;
  const dots = $('#beat-dots');
  if (dots.dataset.beats !== String(beats)) {
    dots.dataset.beats = String(beats);
    dots.innerHTML = Array.from({ length: beats }, (_, i) =>
      `<i class="beat-dot${i === 0 ? ' accent' : ''}" data-beat="${i + 1}"></i>`).join('');
  }
  Array.from(dots.children).forEach((dot, i) => dot.classList.toggle('current', i + 1 === info.beat));
  const number = $('#beat-number');
  number.textContent = String(info.beat);
  number.classList.remove('pulse');
  void number.offsetWidth;
  number.classList.add('pulse');
  $('#beat-mode').textContent = info.counting ? '카운트인' : '녹음 중';
}

function resetBeatIndicator() {
  const box = $('#beat-visual');
  if (!box) return;
  box.classList.remove('on', 'accent');
  $('#beat-number').textContent = '1';
  $('#beat-number').classList.remove('pulse');
  const dots = $('#beat-dots');
  dots.innerHTML = '';
  dots.dataset.beats = '';
  $('#beat-mode').textContent = '카운트인';
}

async function handleFile(e) {
  const file = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    setBusy(true, '오디오를 읽는 중…');
    const buffer = await recorder.decode(file);
    state.audioBuffer = buffer;
    state.audioBlob = file;
    await analyzeAudio(buffer, file.name.replace(/\.[^.]+$/, ''));
  } catch (err) {
    setBusy(false);
    toast('오디오 파일을 읽지 못했습니다. wav·mp3·m4a 파일을 사용해 주세요.');
  }
}

async function loadSample() {
  if (state.busy) return;
  try {
    setBusy(true, '샘플을 준비하는 중…');
    const melody = [
      [60, 1], [60, 1], [67, 1], [67, 1], [69, 1], [69, 1], [67, 2],
      [65, 1], [65, 1], [64, 1], [64, 1], [62, 1], [62, 1], [60, 2]
    ].map(([midi, beats]) => ({ midi, beats }));
    const { samples, sampleRate } = synthHumWav(melody, { bpm: editor.project.bpm || 96, vibrato: 0.3 });
    const wav = encodeWav(samples, sampleRate);
    const buffer = await recorder.decode(wav);
    state.audioBuffer = buffer;
    state.audioBlob = new Blob([wav], { type: 'audio/wav' });
    if (!editor.project.title) editor.project.title = '작은 별';
    await analyzeAudio(buffer, '샘플');
  } catch (err) {
    setBusy(false);
    toast('샘플을 준비하지 못했습니다.');
  }
}

function setBusy(busy, message) {
  state.busy = busy;
  document.body.classList.toggle('busy', busy);
  if (message) $('#record-hint').textContent = message;
  if (busy) $('#monitor-state').textContent = message || '처리 중';
}

async function tick(ms = 30) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** Analyse a buffer, build the note sequence and replace the melody. */
async function analyzeAudio(buffer, sourceLabel = '') {
  setBusy(true, 'AI 모델 로딩 중…');
  await tick(40);
  const startedAt = (typeof performance !== 'undefined' ? performance.now() : Date.now());
  // Spotify Basic Pitch (local model) transcribes the hum; YIN is only the
  // fallback when the model itself cannot start.
  const analysis = await analyzeHumAI(buffer, {
    minDur: 0.075,
    onStatus: (stage, progress) => {
      const pct = typeof progress === 'number' && progress > 0 ? ` ${Math.round(progress * 100)}%` : '';
      const label = stage === 'analyzing' ? `음정·박자 분석 중…${pct}` : `AI 모델 로딩 중…${pct}`;
      $('#record-hint').textContent = label;
      $('#monitor-state').textContent = stage === 'analyzing' ? '분석 중' : 'AI 모델 로딩';
    }
  });
  state.lastAnalysis = {
    engine: analysis.engine || 'yin',
    backend: analysis.backend || '',
    fallback: !!analysis.fallback,
    reason: analysis.fallbackReason || '',
    notes: analysis.notes.length,
    tuningCents: analysis.tuningCents,
    ms: Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - startedAt)
  };
  $('#monitor-state').textContent = '박자를 정리하는 중';
  await tick(10);
  if (!analysis.notes.length) {
    setBusy(false);
    toast('멜로디를 찾지 못했습니다. 조금 더 크고 길게 허밍해 주세요.');
    $('#record-hint').textContent = '다시 시도해 보세요';
    return;
  }
  const key = analysis.key;
  const tonicName = key.tonic;
  const tonicPc = ((TONIC_NAMES_INDEX(tonicName) % 12) + 12) % 12;
  const baseMidi = chooseTonicMidi(analysis.notes, tonicPc);

  editor.pushHistory();
  editor.project.tonic = tonicName;
  editor.project.mode = key.mode;
  editor.project.baseMidi = baseMidi;
  const sounding = analysis.notes.map(n => n.midi).sort((a, b) => a - b);
  editor.project.registerMidi = sounding[sounding.length >> 1] || 67;
  // Keep the raw reading of the recording: every start-point / tempo change is
  // re-quantised from these notes instead of re-analysing the audio.
  editor.project.raw = {
    version: 1,
    events: analysis.notes.map(n => ({
      start: n.start, dur: n.dur, midi: n.midi, cents: n.cents, confidence: n.confidence
    })),
    cut: 0,
    tuningCents: analysis.tuningCents,
    octaveFixes: analysis.octaveFixes || 0,
    source: sourceLabel || '',
    analyzedAt: Date.now()
  };
  editor.project.startOffset = 0;

  // Fit the score to the speed the take was actually sung at — unless the user
  // already chose a tempo themselves, or this is the built-in sample (which was
  // synthesized at the current tempo).
  const estimated = estimateBpm(editor.project.raw.events);
  editor.project.raw.estimatedBpm = estimated || null;
  const autoBpm = !!estimated && !state.bpmManual && sourceLabel !== '샘플';
  if (autoBpm) editor.setBpm(estimated);

  const reflowed = requantizeNotes(editor.project, { offsetTicks: 0, cutIndex: 0 });
  if (!reflowed || !reflowed.notes.some(n => !n.rest)) {
    setBusy(false);
    toast('음표를 만들지 못했습니다.');
    return;
  }
  editor.setMelody(reflowed.notes, { resetHistory: false });
  autoOctaveShift(editor.project);
  editor.selectedId = (editor.project.notes.find(n => !n.rest) || {}).id || null;
  setBusy(false);
  render();
  scheduleSave();
  const detected = analysis.notes.length;
  const tuning = Math.abs(analysis.tuningCents) >= 12 ? ` · ${analysis.tuningCents > 0 ? '+' : ''}${Math.round(analysis.tuningCents)}센트 보정` : '';
  const fallbackNote = analysis.fallback ? ' (AI 대신 기본 엔진으로 분석)' : '';
  const tempoNote = autoBpm ? ` · 부른 속도 ♩=${editor.project.bpm}에 맞춤` : '';
  toast(`${sourceLabel ? sourceLabel + ' · ' : ''}음표 ${detected}개, ${key.tonic} ${key.mode}로 인식했습니다${tuning}${fallbackNote}${tempoNote}`);
  $('#record-hint').textContent = '마음에 들지 않으면 다시 녹음하거나 음표를 직접 고치세요';
  $('#monitor-state').textContent = '완료';
  $('#monitor-note').textContent = '—';
}

/* ------------------------------- start point ------------------------------- */

function stepLabel(offset, timeSig) {
  if (!offset) return '정박';
  const bar = measureTicks(timeSig);
  const beat = beatTicks(timeSig);
  const size = Math.abs(offset);
  let name = `${Math.round(size / beat * 2) / 2}박`;
  if (Math.abs(size - bar / 2) < 0.5) name = '반마디';
  else if (Math.abs(size - beat) < 0.5) name = '1박';
  else if (Math.abs(size - beat / 2) < 0.5) name = '반박';
  else if (Math.abs(size - bar) < 0.5) name = '1마디';
  return (offset > 0 ? '+' : '−') + name;
}

function updateStartControls() {
  const p = editor.project;
  const enabled = hasRaw(p);
  const sub = $('#start-subsection');
  if (sub) sub.classList.toggle('is-disabled', !enabled);
  const stateEl = $('#start-state');
  if (stateEl) stateEl.textContent = enabled ? offsetLabel(p.startOffset || 0, p.timeSig) : '분석 후 사용 가능';
  const stepsEl = $('#start-steps');
  if (stepsEl) {
    const steps = startSteps(p.timeSig);
    const key = steps.join(',');
    if (stepsEl.dataset.steps !== key) {
      stepsEl.dataset.steps = key;
      stepsEl.innerHTML = steps.map(v => `<button data-offset="${v}">${stepLabel(v, p.timeSig)}</button>`).join('');
    }
    const current = Math.round(p.startOffset || 0);
    $$('#start-steps button').forEach(b => {
      b.classList.toggle('active', Number(b.dataset.offset) === current);
      b.disabled = !enabled;
    });
  }
  const cutEl = $('#start-cut');
  if (cutEl) cutEl.textContent = enabled && p.raw.cut > 0 ? `앞 ${p.raw.cut}음 잘라냄` : '앞부분 그대로';
  const hereBtn = $('#btn-start-here');
  if (hereBtn) hereBtn.disabled = !enabled;
}

/**
 * Rebuild the score from the stored raw notes with a new start point / tempo.
 */
function reflowScore({
  offsetTicks = editor.project.startOffset || 0,
  cutIndex = editor.project.raw ? (editor.project.raw.cut || 0) : 0,
  message = ''
} = {}) {
  const p = editor.project;
  if (!hasRaw(p)) return false;
  const lyrics = currentLyrics(p);
  const keepId = editor.selectedId;
  const result = requantizeNotes(p, { offsetTicks, cutIndex, lyrics });
  if (!result || !result.notes.some(n => !n.rest)) {
    toast('이 시작점으로는 음표가 남지 않습니다');
    return false;
  }
  editor.pushHistory();
  p.raw.cut = result.cutIndex;
  p.startOffset = result.offsetTicks;
  editor.setMelody(result.notes, { resetHistory: false });
  const sounding = p.notes.filter(n => !n.rest);
  if (!sounding.some(n => n.id === keepId)) editor.selectedId = sounding[0] ? sounding[0].id : null;
  render();
  scheduleSave();
  if (message) toast(message);
  return true;
}

function applyStartOffset(value) {
  const p = editor.project;
  if (!hasRaw(p)) { toast('먼저 허밍을 녹음하거나 오디오 파일을 분석하세요'); return; }
  const offset = clampOffset(value, p.timeSig);
  if (Math.round(p.startOffset || 0) === offset) return;
  reflowScore({ offsetTicks: offset, message: offsetLabel(offset, p.timeSig) });
}

/** "이 음을 1마디 1박으로": cut everything before the selected note and put it on beat 1. */
function makeStartAtSelection() {
  const p = editor.project;
  const note = editor.selected;
  if (!hasRaw(p)) { toast('먼저 허밍을 녹음하거나 오디오 파일을 분석하세요'); return; }
  if (!note || note.rest) { toast('기준으로 삼을 음표를 선택하세요'); return; }
  let cut = typeof note.src === 'number' ? note.src : -1;
  if (cut < 0) {
    // Note added or edited by hand: count sounding notes up to it.
    const sounding = p.notes.filter(n => !n.rest);
    const upTo = sounding.indexOf(note);
    cut = Math.max(0, Math.min(p.raw.events.length - 1,
      (p.raw.cut || 0) + Math.max(0, upTo)));
  }
  if (reflowScore({ offsetTicks: 0, cutIndex: cut })) {
    toast('선택한 음을 1마디 1박에 맞췄습니다');
  }
}

/** BPM / 보정 단위 / 강도 changes re-fit the melody from the raw notes. */
function maybeReflow(reason) {
  const p = editor.project;
  if (!hasRaw(p)) return false;
  if (!p.notes.some(n => !n.rest)) return false;
  return reflowScore({ message: `${reason}에 맞춰 악보를 다시 정리했습니다` });
}

/**
 * "속도 맞춤": re-estimate the take's tempo from the original notes and refit
 * the score to it. The raw recording stays the reference — nothing is
 * re-analysed, so the melody, start point and lyrics are kept.
 */
function fitTempoToRecording() {
  const p = editor.project;
  if (!hasRaw(p)) {
    toast('먼저 허밍을 녹음하거나 오디오 파일을 불러오세요');
    return;
  }
  const bpm = estimateBpm(rawEventsFrom(p, p.raw.cut || 0));
  if (!bpm) {
    toast('속도를 추정할 만큼 음이 충분하지 않습니다. 조금 더 길게 허밍해 주세요');
    return;
  }
  p.raw.estimatedBpm = bpm;
  const same = bpm === p.bpm;
  if (!same) editor.setBpm(bpm);
  const message = same
    ? `이미 원본 녹음 속도(♩=${bpm})에 맞춰져 있습니다`
    : `원본 녹음 속도 ♩=${bpm}에 맞췄습니다`;
  if (!reflowScore({ message })) {
    render();
  }
}

function TONIC_NAMES_INDEX(name) {
  const map = { C: 0, 'C#': 1, Db: 1, D: 2, 'D#': 3, Eb: 3, E: 4, F: 5, 'F#': 6, Gb: 6, G: 7, 'G#': 8, Ab: 8, A: 9, 'A#': 10, Bb: 10, B: 11 };
  return map[name] ?? 0;
}

/* ------------------------------- edit panel ------------------------------- */

function onNoteClick(note) {
  editor.select(note.id);
  renderScoreArea();
  renderSelection();
  switchTab('edit');
  if (window.innerWidth > 900) {
    $('#lyric-input').focus({ preventScroll: true });
  } else {
    $('#lyric-input').blur();
    const inspector = $('#inspector');
    if (inspector && inspector.getBoundingClientRect().top > window.innerHeight * 0.6) {
      inspector.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }
}

/* ------------------------- reference pitch / recording ------------------------- */

/** The key's tonic button ("기준음 듣기 · G4") and the raw recording download. */
function bindReference() {
  $('#btn-reference').addEventListener('click', playReference);
  $('#ref-octave-seg').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    state.refOctave = Number(b.dataset.refOct);
    updateReference();
  });
  $('#btn-save-wav').addEventListener('click', saveRecordingWav);
}

/** Play the current key's tonic as a soft piano tone to hum against. */
function playReference() {
  const p = editor.project;
  const midi = tonicReferenceMidi(p.tonic, state.refOctave);
  state.lastReferenceMidi = midi;
  player.reference(midi, { tone: 'piano', duration: 1.2 });
  const btn = $('#btn-reference');
  btn.classList.add('is-on');
  clearTimeout(state.refTimer);
  state.refTimer = setTimeout(() => btn.classList.remove('is-on'), 280);
}

/** Keep the reference label, octave toggle and WAV button in step with the key. */
function updateReference() {
  const p = editor.project;
  const label = referenceLabel(p.tonic, state.refOctave);
  const note = $('#reference-note');
  if (note) note.textContent = label;
  const btn = $('#btn-reference');
  if (btn) btn.setAttribute('aria-label', `${label} 기준음 듣기`);
  const hint = $('#key-hint');
  if (hint) hint.textContent = `${p.tonic} ${p.mode === 'minor' ? '단조' : '장조'}`;
  $$('#ref-octave-seg button').forEach(b => b.classList.toggle('active', Number(b.dataset.refOct) === state.refOctave));
  const wav = $('#btn-save-wav');
  if (wav) wav.disabled = !state.audioBuffer;
}

/** Download the raw recording (not the transcribed score) as a 16-bit WAV. */
function saveRecordingWav() {
  const buffer = state.audioBuffer;
  if (!buffer) {
    toast('저장할 녹음이 없습니다. 먼저 허밍을 녹음하거나 파일을 불러오세요');
    return;
  }
  const wav = wavFromAudio(buffer);
  if (!wav) { toast('녹음을 wav로 만들지 못했습니다'); return; }
  const name = `${safeFilename(editor.project.title, 'hummer-and-summer')}-recording.wav`;
  downloadBlob(new Blob([wav], { type: 'audio/wav' }), name);
  toast('녹음 원본을 .wav로 저장했습니다');
}

function bindEditPanel() {
  const audition = (delta) => {
    const note = editor.selected;
    if (!note) return;
    const midi = soundingMidi(editor.project, note) + delta;
    player.audition(midi, { tone: state.tone });
  };
  $('#btn-pitch-down').addEventListener('click', () => { audition(-1); editor.transposed(-1); });
  $('#btn-pitch-up').addEventListener('click', () => { audition(1); editor.transposed(1); });
  $('#btn-dur-short').addEventListener('click', () => editor.cycleDuration(-1));
  $('#btn-dur-long').addEventListener('click', () => editor.cycleDuration(1));
  $('#btn-dot').addEventListener('click', () => editor.toggleDot());
  $('#btn-split').addEventListener('click', () => editor.splitSelected());
  $('#btn-join').addEventListener('click', () => editor.joinSelected());
  $('#btn-rest').addEventListener('click', () => editor.toggleRest());
  $('#btn-add').addEventListener('click', () => editor.addNote());
  $('#btn-delete').addEventListener('click', () => editor.deleteSelected());
  $('#btn-undo').addEventListener('click', () => editor.undo());
  $('#btn-redo').addEventListener('click', () => editor.redo());
  $('#btn-select-prev').addEventListener('click', () => editor.selectNext(-1));
  $('#btn-select-next').addEventListener('click', () => editor.selectNext(1));

  let lyricTimer = 0;
  $('#lyric-input').addEventListener('input', (e) => {
    const value = e.target.value;
    clearTimeout(lyricTimer);
    lyricTimer = setTimeout(() => {
      editor.setLyric(value);
      renderSelection();
    }, 180);
  });
  $('#lyric-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      editor.setLyric(e.target.value);
      editor.selectNext(1);
      $('#lyric-input').value = editor.selected ? editor.selected.lyric : '';
      $('#lyric-input').focus();
      $('#lyric-input').select();
    }
  });
  $('#lyric-next').addEventListener('click', () => {
    editor.setLyric($('#lyric-input').value);
    editor.selectNext(1);
    $('#lyric-input').value = editor.selected ? editor.selected.lyric : '';
    $('#lyric-input').focus();
    $('#lyric-input').select();
  });
  $('#btn-bulk-lyrics').addEventListener('click', openBulkLyrics);
  $('#labels-check').addEventListener('change', (e) => {
    state.showLabels = e.target.checked;
    renderScoreArea();
  });
  $('#label-mode-seg').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    state.labelMode = b.dataset.mode;
    $$('#label-mode-seg button').forEach(x => x.classList.toggle('active', x === b));
    renderScoreArea();
  });
  $('#print-labels-check').addEventListener('change', (e) => { state.printHideLabels = e.target.checked; });
}

/* ------------------------------- modals ------------------------------- */

function openModal(html, { onMount } = {}) {
  const root = $('#modal-root');
  root.innerHTML = `<div class="modal-backdrop"><div class="modal" role="dialog" aria-modal="true">${html}</div></div>`;
  const backdrop = root.firstElementChild;
  backdrop.addEventListener('pointerdown', (e) => {
    if (e.target === backdrop) closeModal();
  });
  root.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); }, { once: true });
  if (onMount) onMount(root);
  return root;
}

function closeModal() {
  $('#modal-root').innerHTML = '';
}

function openBulkLyrics() {
  const notes = editor.project.notes.filter(n => !n.rest);
  if (!notes.length) { toast('먼저 멜로디를 만드세요'); return; }
  const html = `
    <div class="modal-head">
      <h2>가사 일괄 입력</h2>
      <p>음표 ${notes.length}개에 가사를 나눠 붙입니다. 띄어쓰기 단위 또는 음절 단위로 나눌 수 있습니다.</p>
    </div>
    <div class="modal-body">
      <div class="field-row">
        <label class="field grow"><span>나누는 방식</span>
          <select id="bulk-mode">
            <option value="word">띄어쓰기 단위 (한 단어 = 한 음표)</option>
            <option value="syllable">음절 단위 (한 글자 = 한 음표)</option>
          </select>
        </label>
      </div>
      <label class="field"><span>가사</span>
        <textarea id="bulk-text" placeholder="작은 별이 빛나요" autocomplete="off"></textarea>
      </label>
      <div class="subsection" style="border-top:0;padding-top:0">
        <div class="subsection-head"><h3>미리보기</h3><span id="bulk-count" class="count-note"></span></div>
        <div class="preview-chips" id="bulk-preview"></div>
      </div>
    </div>
    <div class="modal-foot">
      <button class="btn ghost" data-close>취소</button>
      <button class="btn primary" id="bulk-apply">적용</button>
    </div>`;
  openModal(html, {
    onMount(root) {
      const text = $('#bulk-text', root);
      const mode = $('#bulk-mode', root);
      const preview = $('#bulk-preview', root);
      const update = () => {
        const values = editor.distributePreview(text.value, mode.value);
        preview.innerHTML = values.slice(0, 40).map((v, i) => `<span class="preview-chip"><em>${i + 1}</em>${v || '—'}</span>`).join('');
        $('#bulk-count', root).textContent = `${values.filter(Boolean).length} / ${values.length}`;
      };
      text.addEventListener('input', update);
      mode.addEventListener('change', update);
      update();
      $$('[data-close]', root).forEach(b => b.addEventListener('click', closeModal));
      $('#bulk-apply', root).addEventListener('click', () => {
        editor.pushHistory();
        editor.fillLyrics(text.value, mode.value);
        closeModal();
        render();
        scheduleSave();
        toast('가사를 적용했습니다');
      });
      setTimeout(() => text.focus(), 60);
    }
  });
}

function openLibrary() {
  store.listSongs().then(songs => {
    const rows = songs.filter(s => !s.id.startsWith('__setting__'));
    const html = `
      <div class="modal-head">
        <h2>내 곡</h2>
        <p>이 브라우저에 자동 저장된 곡입니다.</p>
      </div>
      <div class="modal-body">
        <div class="library-list">
          ${rows.length ? rows.map(s => `
            <div class="library-item" data-id="${s.id}">
              <div class="lib-main">
                <strong>${escapeHtml(s.title || '제목 없는 곡')}</strong>
                <small>${escapeHtml(s.tonic || 'C')} ${s.mode === 'minor' ? 'minor' : 'major'} · ${s.bpm || 96} BPM · ${formatDate(s.updatedAt)}</small>
              </div>
              <button data-load="${s.id}">열기</button>
              <button class="danger" data-del="${s.id}">삭제</button>
            </div>`).join('') : '<div class="library-empty">아직 저장된 곡이 없습니다.</div>'}
        </div>
      </div>
      <div class="modal-foot"><button class="btn ghost" data-close>닫기</button></div>`;
    openModal(html, {
      onMount(root) {
        $$('[data-close]', root).forEach(b => b.addEventListener('click', closeModal));
        $$('[data-load]', root).forEach(b => b.addEventListener('click', async () => {
          const song = await store.loadSong(b.dataset.load);
          if (!song) return;
          closeModal();
          await loadProjectRecord(song);
        }));
        $$('[data-del]', root).forEach(b => b.addEventListener('click', async () => {
          if (!confirm('이 곡을 삭제할까요?')) return;
          await store.deleteSong(b.dataset.del);
          openLibrary();
        }));
      }
    });
  });
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function formatDate(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return `${d.getMonth() + 1}.${d.getDate()}`;
}

async function loadProjectRecord(song) {
  player.stop();
  const project = { ...createProject(), ...song };
  delete project.audio;
  editor.setProject(project);
  state.audioBuffer = null;
  state.audioBlob = null;
  if (song.audio instanceof Blob) {
    try {
      state.audioBuffer = await recorder.decode(song.audio);
      state.audioBlob = song.audio;
    } catch (e) { /* ignore */ }
  }
  updateAll();
  toast('곡을 불러왔습니다');
}

/* ------------------------------- export panel ------------------------------- */

function bindExportPanel() {
  $('#btn-midi').addEventListener('click', () => {
    if (!hasNotes()) return;
    const bytes = buildMidi(editor.project);
    downloadBlob(new Blob([bytes], { type: 'audio/midi' }), `${safeFilename(editor.project.title, 'hummer-and-summer')}.mid`);
    toast('MIDI 파일을 내려받았습니다');
  });
  $('#btn-musicxml').addEventListener('click', () => {
    if (!hasNotes()) return;
    const xml = buildMusicXML(editor.project);
    downloadBlob(new Blob([xml], { type: 'application/vnd.recordare.musicxml+xml' }), `${safeFilename(editor.project.title, 'hummer-and-summer')}.musicxml`);
    toast('MusicXML 파일을 내려받았습니다');
  });
  $('#btn-json-save').addEventListener('click', () => {
    const json = buildProjectJSON(editor.project);
    downloadBlob(new Blob([json], { type: 'application/json' }), `${safeFilename(editor.project.title, 'hummer-and-summer')}.json`);
    toast('프로젝트 파일을 저장했습니다');
  });
  $('#btn-json-load').addEventListener('click', () => $('#json-input').click());
  $('#json-input').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    try {
      const data = parseProjectJSON(await file.text());
      const project = { ...createProject(), ...data, id: data.id || createProject().id };
      editor.setProject(project);
      updateAll();
      scheduleSave();
      toast('프로젝트를 불러왔습니다');
    } catch (err) {
      toast('프로젝트 파일을 읽지 못했습니다');
    }
  });
  $('#btn-print-card').addEventListener('click', printScore);
  $('#credit-lyricist-input').addEventListener('input', (e) => {
    editor.project.lyricist = e.target.value;
    render();
    scheduleSave();
  });
  $('#credit-composer-input').addEventListener('input', (e) => {
    editor.project.composer = e.target.value;
    render();
    scheduleSave();
  });
}

function hasNotes() {
  if (!editor.project.notes.some(n => !n.rest)) { toast('먼저 멜로디를 만드세요'); return false; }
  return true;
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function renderLibrary() {
  const list = $('#library-list');
  if (!list) return;
  store.listSongs().then(songs => {
    const rows = songs.filter(s => !s.id.startsWith('__setting__')).slice(0, 4);
    if (!rows.length) {
      list.innerHTML = '<div class="library-empty">저장된 곡이 여기에 표시됩니다.</div>';
      return;
    }
    list.innerHTML = rows.map(s => `
      <div class="library-item" data-id="${s.id}">
        <div class="lib-main">
          <strong>${escapeHtml(s.title || '제목 없는 곡')}</strong>
          <small>${escapeHtml(s.tonic || 'C')} ${s.mode === 'minor' ? 'minor' : 'major'} · ${formatDate(s.updatedAt)}</small>
        </div>
        <button data-load="${s.id}">열기</button>
      </div>`).join('');
    $$('[data-load]', list).forEach(b => b.addEventListener('click', async () => {
      const song = await store.loadSong(b.dataset.load);
      if (song) loadProjectRecord(song);
    }));
  });
}

/* ------------------------------- print ------------------------------- */

function printScore() {
  if (!hasNotes()) return;
  const p = editor.project;
  const root = $('#print-root');
  root.innerHTML = `
    <div class="print-page">
      <div class="print-head">
        <div class="print-title">${escapeHtml(p.title || '제목 없는 곡')}</div>
        <div class="print-sub">
          <span>${escapeHtml([p.lyricist ? '작사 ' + p.lyricist : '', p.composer ? '작곡 ' + p.composer : ''].filter(Boolean).join('  ·  '))}</span>
          <span>${keyTextKo(p)} · ${p.timeSig} · ♩=${p.bpm}</span>
        </div>
      </div>
      <div class="print-score" id="print-score"></div>
      <div class="print-foot"><span>허머앤서머 · Hummer &amp; Summer</span><span>1</span></div>
    </div>`;
  const host = $('#print-score');
  const measures = layoutScore(p, { width: 690, space: 12.4 }).totalMeasures;
  let printSpace = 12.4;
  if (measures <= 8) {
    for (const candidate of [12.4, 11.6, 10.8, 10.0, 9.4, 8.8]) {
      if (layoutScore(p, { width: 690, space: candidate }).systems.length === 1) { printSpace = candidate; break; }
    }
  }
  renderScore(p, host, {
    width: 690,
    space: printSpace,
    showLabels: state.showLabels && !state.printHideLabels,
    labelMode: state.labelMode,
    selectedId: null,
    print: true
  });
  const done = () => { window.removeEventListener('afterprint', done); setTimeout(() => { root.innerHTML = ''; }, 400); };
  window.addEventListener('afterprint', done);
  setTimeout(() => window.print(), 120);
}

/* ------------------------------- persistence ------------------------------- */

function scheduleSave() {
  const stateEl = $('#save-state');
  stateEl.classList.add('busy');
  $('#save-text').textContent = '저장 중';
  clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(saveNow, 800);
}

async function saveNow() {
  try {
    const record = await store.saveSong(editor.project, state.audioBlob);
    await store.saveSetting('lastId', record.id);
    $('#save-state').classList.remove('busy');
    $('#save-text').textContent = '저장됨';
    renderLibrary();
  } catch (e) {
    $('#save-state').classList.remove('busy');
    $('#save-text').textContent = '저장 실패';
  }
}

async function loadLastProject() {
  try {
    const lastId = await store.readSetting('lastId');
    if (!lastId) { render(); return; }
    const song = await store.loadSong(lastId);
    if (song) await loadProjectRecord(song);
    else render();
  } catch (e) {
    render();
  }
}

/* ------------------------------- misc ------------------------------- */

let toastTimer = 0;
function toast(message) {
  const node = $('#toast');
  node.textContent = message;
  node.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove('show'), 3200);
}

function bindKeyboard() {
  document.addEventListener('keydown', (e) => {
    const tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target.isContentEditable) return;
    if (e.key === ' ') { e.preventDefault(); if (state.playing) stopPlayback(); else startPlayback(); }
    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && editor.selected) {
      e.preventDefault();
      const delta = e.key === 'ArrowUp' ? 1 : -1;
      player.audition(soundingMidi(editor.project, editor.selected) + delta, { tone: state.tone });
      editor.transposed(delta);
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) editor.redo(); else editor.undo();
    }
    if (e.key === 'Delete' || e.key === 'Backspace') {
      if (editor.selected) { e.preventDefault(); editor.deleteSelected(); }
    }
  });
}

function observeResize() {
  const target = $('#score-host');
  if (!target || !('ResizeObserver' in window)) return;
  const ro = new ResizeObserver(() => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (editor.project.notes.some(n => !n.rest)) renderScoreArea();
    }, 140);
  });
  ro.observe(target);
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  if (!/^https?:$/.test(location.protocol)) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') saveNow();
});

window.__humscore = {
  editor, player, recorder, state, render, analyzeAudio, buildMidi, buildMusicXML, layoutScore,
  reflowScore, applyStartOffset, makeStartAtSelection, hasRaw: () => hasRaw(editor.project),
  playReference, saveRecordingWav, referenceMidi: () => tonicReferenceMidi(editor.project.tonic, state.refOctave)
};

boot();
