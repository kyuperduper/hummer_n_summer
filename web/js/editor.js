/* HumScore — editing model with undo/redo */
import { DURATIONS, makeId, nearestPitchWithPc, measureTicks } from './theory.js';
import { splitAtBarlines, exactValues } from './quantize.js';
import { applyLyrics, distributeLyrics } from './lyrics.js';
import { applyKey, rebaseTo, autoOctaveShift, shiftOctave } from './project.js';

const DUR_ORDER = [6, 8, 12, 16, 24, 36, 48, 72, 96, 144, 192];

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

export class Editor {
  constructor(project) {
    this.project = project;
    this.selectedId = null;
    this.history = [];
    this.future = [];
    this.listeners = new Set();
    this.limit = 80;
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(reason = 'change') {
    this.project.updatedAt = Date.now();
    for (const fn of this.listeners) fn(this.project, reason);
  }

  setProject(project) {
    this.project = project;
    this.selectedId = null;
    this.history = [];
    this.future = [];
    this.emit('load');
  }

  snapshot() {
    const p = this.project;
    return clone({
      notes: p.notes,
      tonic: p.tonic,
      mode: p.mode,
      baseMidi: p.baseMidi,
      octaveShift: p.octaveShift,
      bpm: p.bpm,
      timeSig: p.timeSig,
      grid: p.grid,
      quantStrength: p.quantStrength,
      startOffset: p.startOffset || 0,
      rawCut: p.raw ? p.raw.cut || 0 : 0
    });
  }

  pushHistory() {
    this.history.push(this.snapshot());
    if (this.history.length > this.limit) this.history.shift();
    this.future = [];
  }

  restore(snap) {
    const { rawCut, ...rest } = snap;
    Object.assign(this.project, rest);
    if (this.project.raw && typeof rawCut === 'number') this.project.raw.cut = rawCut;
    this.ensureSelection();
    this.emit('history');
  }

  undo() {
    if (!this.history.length) return false;
    this.future.push(this.snapshot());
    this.restore(this.history.pop());
    return true;
  }

  redo() {
    if (!this.future.length) return false;
    this.history.push(this.snapshot());
    this.restore(this.future.pop());
    return true;
  }

  ensureSelection() {
    if (!this.project.notes.some(n => n.id === this.selectedId)) {
      const first = this.project.notes.find(n => !n.rest) || this.project.notes[0];
      this.selectedId = first ? first.id : null;
    }
  }

  get selected() {
    return this.project.notes.find(n => n.id === this.selectedId) || null;
  }

  select(id, { silent = true } = {}) {
    this.selectedId = id;
    if (!silent) this.emit('select');
  }

  selectNext(delta = 1) {
    const notes = this.project.notes.filter(n => !n.rest);
    if (!notes.length) return;
    const idx = notes.findIndex(n => n.id === this.selectedId);
    const next = notes[Math.max(0, Math.min(notes.length - 1, idx + delta))] || notes[0];
    this.selectedId = next.id;
    this.emit('select');
  }

  /** Remove trailing rests, split across bars, add ties, pad the final bar. */
  normalize() {
    let notes = this.project.notes.map(n => ({ ...n }));
    while (notes.length && notes[notes.length - 1].rest) notes.pop();
    if (!notes.length) { this.project.notes = []; return; }
    notes = notes.map(n => ({
      ...n,
      dur: Math.max(6, Math.round(n.dur || 48)),
      lyric: n.lyric || '',
      relSemi: n.rest ? (n.relSemi || 0) : Math.round(n.relSemi || 0)
    }));
    const split = splitAtBarlines(notes, this.project.timeSig, {
      padEnd: true,
      pickupTicks: this.pickupTicks()
    });
    const seen = new Set();
    split.forEach(n => {
      if (!n.id || seen.has(n.id)) n.id = makeId();
      seen.add(n.id);
      n.tie = !!n.tie && !n.rest;
    });
    this.project.notes = split;
    this.ensureSelection();
  }

  /** Length (ticks) of a 못갖춘마디 at the start, 0 for a regular downbeat. */
  pickupTicks() {
    const bar = measureTicks(this.project.timeSig);
    const offset = Math.round(this.project.startOffset || 0);
    return offset > 0 ? Math.min(bar - 1, offset) : 0;
  }

  /** Replace the whole melody (after analysis), resetting history. */
  setMelody(notes, { resetHistory = true } = {}) {
    this.project.notes = notes.map(n => ({ ...n, id: n.id || makeId(), lyric: n.lyric || '', tie: !!n.tie }));
    this.selectedId = null;
    this.normalize();
    if (resetHistory) { this.history = []; this.future = []; }
    this.emit('melody');
  }

  transposed(delta) {
    const note = this.selected;
    if (!note || note.rest) return;
    this.pushHistory();
    note.relSemi = Math.max(-36, Math.min(36, (note.relSemi || 0) + delta));
    this.emit('pitch');
  }

  cycleDuration(dir = 1) {
    const note = this.selected;
    if (!note) return;
    this.pushHistory();
    let idx = DUR_ORDER.indexOf(note.dur);
    if (idx < 0) {
      // find the closest step
      idx = 0;
      for (let i = 0; i < DUR_ORDER.length; i++) if (DUR_ORDER[i] <= note.dur) idx = i;
    }
    idx = Math.max(0, Math.min(DUR_ORDER.length - 1, idx + dir));
    note.dur = DUR_ORDER[idx];
    this.normalize();
    this.emit('duration');
  }

  setDuration(ticks) {
    const note = this.selected;
    if (!note) return;
    this.pushHistory();
    note.dur = Math.max(6, ticks);
    this.normalize();
    this.emit('duration');
  }

  toggleDot() {
    const note = this.selected;
    if (!note) return;
    this.pushHistory();
    note.dur = note.dur === 72 ? 48 : note.dur === 36 ? 24 : note.dur === 144 ? 96 : Math.round(note.dur * 3 / 2);
    this.normalize();
    this.emit('duration');
  }

  splitSelected() {
    const note = this.selected;
    if (!note) return;
    const index = this.project.notes.indexOf(note);
    if (note.dur <= 6) return;
    this.pushHistory();
    const half = Math.max(6, Math.round(note.dur / 2));
    const parts = exactValues(half);
    note.dur = parts[0].ticks;
    const inserted = [];
    parts.slice(1).forEach(p => inserted.push({ ...note, id: makeId(), dur: p.ticks, lyric: '', tie: true }));
    inserted.push({ ...note, id: makeId(), dur: half, lyric: '', tie: false });
    this.project.notes.splice(index + 1, 0, ...inserted);
    this.normalize();
    this.emit('split');
  }

  joinSelected() {
    const note = this.selected;
    if (!note) return;
    const index = this.project.notes.indexOf(note);
    const next = this.project.notes[index + 1];
    if (!next) return;
    this.pushHistory();
    if (next.rest && !note.rest) {
      note.dur += next.dur;
      this.project.notes.splice(index + 1, 1);
    } else if (note.rest && !next.rest) {
      next.dur += note.dur;
      this.project.notes.splice(index, 1);
      this.selectedId = next.id;
    } else {
      note.dur += next.dur;
      this.project.notes.splice(index + 1, 1);
    }
    this.normalize();
    this.emit('join');
  }

  toggleRest() {
    const note = this.selected;
    if (!note) return;
    this.pushHistory();
    note.rest = !note.rest;
    note.lyric = '';
    this.normalize();
    this.emit('rest');
  }

  addNote() {
    const notes = this.project.notes;
    this.pushHistory();
    const sel = this.selected;
    const source = sel || notes[notes.length - 1];
    const index = sel ? notes.indexOf(sel) : notes.length - 1;
    const note = {
      id: makeId(),
      rest: false,
      relSemi: source && !source.rest ? source.relSemi : 0,
      dur: 48,
      lyric: '',
      tie: false
    };
    notes.splice(index + 1, 0, note);
    this.selectedId = note.id;
    this.normalize();
    this.emit('add');
  }

  deleteSelected() {
    const note = this.selected;
    if (!note) return;
    this.pushHistory();
    const index = this.project.notes.indexOf(note);
    this.project.notes.splice(index, 1);
    this.selectedId = null;
    this.normalize();
    this.emit('delete');
  }

  setLyric(text) {
    const note = this.selected;
    if (!note) return;
    note.lyric = text;
    this.emit('lyric');
  }

  fillLyrics(text, mode = 'word', fromStart = false) {
    this.pushHistory();
    const notes = this.project.notes;
    let start = 0;
    if (!fromStart && this.selectedId) {
      const idx = notes.findIndex(n => n.id === this.selectedId);
      if (idx >= 0) start = idx;
    }
    applyLyrics(notes, text, mode, start);
    this.emit('lyrics');
    return notes;
  }

  distributePreview(text, mode = 'word') {
    const notes = this.project.notes.filter(n => !n.rest);
    return distributeLyrics(text, notes.length, mode);
  }

  setBpm(bpm) {
    this.project.bpm = Math.max(30, Math.min(240, Math.round(bpm) || 96));
    this.emit('tempo');
  }

  setTimeSig(sig) {
    this.pushHistory();
    this.project.timeSig = sig;
    this.normalize();
    this.emit('meter');
  }

  setKey(tonic, mode) {
    this.pushHistory();
    applyKey(this.project, tonic, mode);
    this.emit('key');
  }

  makeTonic() {
    if (!this.selectedId) return false;
    this.pushHistory();
    const ok = rebaseTo(this.project, this.selectedId);
    if (ok) autoOctaveShift(this.project);
    this.emit('key');
    return ok;
  }

  setOctave(delta) {
    this.pushHistory();
    shiftOctave(this.project, delta);
    this.emit('octave');
  }

  autoOctave() {
    this.pushHistory();
    autoOctaveShift(this.project);
    this.emit('octave');
  }

  analyzerSettings() {
    const p = this.project;
    return {
      bpm: p.bpm,
      timeSig: p.timeSig,
      grid: p.grid,
      strength: p.quantStrength,
      minDur: 0.065
    };
  }
}
