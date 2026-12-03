/* HumScore — project model helpers */
import {
  nearestPitchWithPc, pitchClass, midiToPitchClass, TONIC_NAMES, parsePitchName, fifthsFor
} from './theory.js';

let counter = 0;
export function uid(prefix = 'n') {
  counter += 1;
  return prefix + Date.now().toString(36) + counter.toString(36) + Math.random().toString(36).slice(2, 5);
}

export function createProject(overrides = {}) {
  return {
    id: uid('song'),
    title: '',
    lyricist: '',
    composer: '',
    tonic: 'C',
    mode: 'major',
    baseMidi: 60,
    bpm: 96,
    timeSig: '4/4',
    grid: '1/16',
    quantStrength: 0.9,
    octaveShift: 0,
    registerMidi: 67,
    startOffset: 0,
    raw: null,
    notes: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides
  };
}

export function soundingMidi(project, note) {
  return project.baseMidi + (note.relSemi || 0) + 12 * (project.octaveShift || 0);
}

export function hasMusic(project) {
  return project.notes.some(n => !n.rest);
}

export function musicNotes(project) {
  return project.notes.filter(n => !n.rest);
}

/**
 * Transpose the whole melody to a new key (relative intervals preserved) while
 * keeping the melody in the same register. Choosing keys repeatedly must not
 * walk the song down (or up) an octave, so the target register is fixed.
 */
export function applyKey(project, tonic, mode) {
  const pc = pitchClass(tonic);
  const notes = project.notes.filter(n => !n.rest);
  const rels = notes.map(n => n.relSemi || 0).sort((a, b) => a - b);
  const medianRel = rels.length ? rels[rels.length >> 1] : 0;
  const target = project.registerMidi || 67;
  const wanted = target - medianRel;
  let best = null;
  for (let oct = 1; oct <= 7; oct++) {
    const candidate = 12 * (oct + 1) + pc;
    const score = Math.abs(candidate - wanted);
    if (!best || score < best.score) best = { midi: candidate, score };
  }
  project.baseMidi = best.midi;
  project.tonic = tonic;
  project.mode = mode;
  return project;
}

/**
 * Make the selected note the tonic ("도"). Sounding pitches stay the same;
 * the notation is re-interpreted, and the key signature follows.
 */
export function rebaseTo(project, noteId) {
  const index = project.notes.findIndex(n => n.id === noteId);
  if (index < 0 || project.notes[index].rest) return false;
  const note = project.notes[index];
  const shift = note.relSemi || 0;
  const abs = project.baseMidi + shift;
  project.baseMidi = abs;
  project.notes.forEach(n => {
    if (n.rest) return;
    n.relSemi = (n.relSemi || 0) - shift;
  });
  const pc = ((abs % 12) + 12) % 12;
  const flatPreferred = fifthsFor(project.tonic, project.mode) < 0;
  project.tonic = midiToPitchClass(abs, flatPreferred ? -1 : 0);
  if (!parsePitchName(project.tonic)) project.tonic = TONIC_NAMES[pc];
  project.updatedAt = Date.now();
  return true;
}

/** Pick an octave shift that keeps the melody in a comfortable treble register. */
export function autoOctaveShift(project, targetMidi = 69) {
  const notes = musicNotes(project);
  if (!notes.length) return 0;
  const midis = notes.map(n => project.baseMidi + n.relSemi).sort((a, b) => a - b);
  const median = midis[midis.length >> 1];
  let shift = Math.round((targetMidi - median) / 12);
  shift = Math.max(-2, Math.min(2, shift));
  project.octaveShift = shift;
  return shift;
}

export function shiftOctave(project, delta) {
  project.octaveShift = Math.max(-3, Math.min(3, (project.octaveShift || 0) + delta));
  return project.octaveShift;
}

export function keyText(project) {
  return `${project.tonic} ${project.mode === 'minor' ? 'minor' : 'major'}`;
}

export function keyTextKo(project) {
  return `${project.tonic} ${project.mode === 'minor' ? '단조' : '장조'}`;
}

export function summarize(project) {
  const notes = musicNotes(project);
  const withLyrics = notes.filter(n => n.lyric).length;
  return {
    notes: notes.length,
    lyrics: withLyrics,
    key: keyText(project),
    bpm: project.bpm,
    timeSig: project.timeSig,
    empty: notes.length === 0
  };
}
