/* HumScore — music theory core
 * Pure, DOM-free module: key signatures, spelling, durations, bars.
 */

export const LETTERS = ['C', 'D', 'E', 'F', 'G', 'A', 'B'];
export const LETTER_PC = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
export const SHARP_ORDER = ['F', 'C', 'G', 'D', 'A', 'E', 'B'];
export const FLAT_ORDER = ['B', 'E', 'A', 'D', 'G', 'C', 'F'];

/** Circle-of-fifths positions for the keys shown in the UI. */
export const MAJOR_KEYS = [
  ['Cb', -7], ['Gb', -6], ['Db', -5], ['Ab', -4], ['Eb', -3], ['Bb', -2], ['F', -1],
  ['C', 0], ['G', 1], ['D', 2], ['A', 3], ['E', 4], ['B', 5], ['F#', 6], ['C#', 7]
];
export const MINOR_KEYS = [
  ['Ab', -7], ['Eb', -6], ['Bb', -5], ['F', -4], ['C', -3], ['G', -2], ['D', -1],
  ['A', 0], ['E', 1], ['B', 2], ['F#', 3], ['C#', 4], ['G#', 5], ['D#', 6], ['A#', 7]
];

const MAJOR_FIFTHS = new Map(MAJOR_KEYS);
const MINOR_FIFTHS = new Map(MINOR_KEYS);

export const TONIC_NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
const PC_TO_SHARP = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const PC_TO_FLAT = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];

/** Ticks per whole note is 192; a quarter is 48. Triplets fit exactly (16). */
export const TICKS_QUARTER = 48;
export const TICKS_WHOLE = 192;

export function parsePitchName(name) {
  const m = /^([A-G])([#b]{0,2})$/.exec(String(name || '').trim());
  if (!m) return null;
  const base = LETTER_PC[m[1]];
  let alter = 0;
  for (const ch of m[2]) alter += ch === '#' ? 1 : -1;
  return { letter: m[1], alter, pc: ((base + alter) % 12 + 12) % 12 };
}

export function pitchClass(name) {
  const p = parsePitchName(name);
  return p ? p.pc : 0;
}

/** Name a MIDI pitch as a pitch class (sharp/flat preference by key fifths). */
export function midiToPitchClass(midi, fifths = 0) {
  const pc = ((Math.round(midi) % 12) + 12) % 12;
  return fifths < 0 ? PC_TO_FLAT[pc] : PC_TO_SHARP[pc];
}

export function midiToName(midi) {
  const m = Math.round(midi);
  const oct = Math.floor(m / 12) - 1;
  return PC_TO_SHARP[((m % 12) + 12) % 12] + oct;
}

export function fifthsFor(tonic, mode = 'major') {
  const map = mode === 'minor' ? MINOR_FIFTHS : MAJOR_FIFTHS;
  if (map.has(tonic)) return map.get(tonic);
  // fall back: compute from pitch class using the usual enharmonic spelling
  const pc = pitchClass(tonic);
  const majorByPc = { 0: 0, 1: -5, 2: 2, 3: -3, 4: 4, 5: -1, 6: 6, 7: 1, 8: -4, 9: 3, 10: -2, 11: 5 };
  if (mode === 'minor') {
    const relMajor = (pc + 3) % 12;
    return majorByPc[relMajor];
  }
  return majorByPc[pc];
}

/** Per-letter alteration map supplied by a key signature. */
export function keyAlterations(fifths) {
  const map = { C: 0, D: 0, E: 0, F: 0, G: 0, A: 0, B: 0 };
  if (fifths > 0) for (let i = 0; i < Math.min(7, fifths); i++) map[SHARP_ORDER[i]] = 1;
  if (fifths < 0) for (let i = 0; i < Math.min(7, -fifths); i++) map[FLAT_ORDER[i]] = -1;
  return map;
}

/** Pitch classes belonging to the key's diatonic scale. */
export function scalePitchClasses(fifths) {
  const alt = keyAlterations(fifths);
  return LETTERS.map(l => ((LETTER_PC[l] + alt[l]) % 12 + 12) % 12);
}

export function scaleLetterAlterations(fifths) {
  return keyAlterations(fifths);
}

/** Absolute MIDI of a written letter/alter/octave. C4 = 60. */
export function midiOf(letter, alter = 0, octave = 4) {
  return 12 * (octave + 1) + LETTER_PC[letter] + alter;
}

export function tonicMidiOf(name, octave = 4) {
  return midiOf(parsePitchName(name).letter, parsePitchName(name).alter, octave);
}

/**
 * Reference pitch for a key's tonic as it is sung, not as it is engraved:
 * octave 4 is a comfortable middle voice, octave 3 suits a low male hum.
 * The key's own spelling is kept, so Eb stays Eb (D# would sound the same).
 */
export function tonicReferenceMidi(tonic, octave = 4) {
  const p = parsePitchName(tonic);
  if (!p) return midiOf('C', 0, octave);
  return midiOf(p.letter, p.alter, octave);
}

/** Label for a reference pitch, e.g. "Eb3" or "G4". */
export function referenceLabel(tonic, octave = 4) {
  const p = parsePitchName(tonic);
  const name = p ? p.letter + accidentalText(p.alter) : 'C';
  return `${name}${octave}`;
}

/**
 * Spell a sounding MIDI pitch in a key: letter, chromatic alteration, octave,
 * the accidental that must actually be drawn (after the key signature), and a
 * diatonic step index used for staff placement.
 */
export function spell(midi, fifths = 0) {
  const m = Math.round(midi);
  const pc = ((m % 12) + 12) % 12;
  const sig = keyAlterations(fifths);
  const diatonic = keyAlterations(fifths);

  // 1) Prefer a diatonic spelling: the letter whose signature alteration yields this pc.
  for (const letter of LETTERS) {
    const natural = LETTER_PC[letter];
    const alt = sig[letter];
    if (((natural + alt) % 12 + 12) % 12 === pc) {
      const baseOct = Math.floor(m / 12) - 1;
      const octave = natural + alt > pc ? baseOct - 1 : baseOct;
      return {
        letter, alter: alt, octave, drawn: 0,
        step: octave * 7 + LETTERS.indexOf(letter),
        name: letter + accidentalText(alt) + octave
      };
    }
  }

  // 2) Chromatic pitch: choose the nearest natural letter, tie-break by key
  //    direction and by the melodic context-free convention (sharps upward).
  let best = null;
  for (const letter of LETTERS) {
    const natural = LETTER_PC[letter];
    let diff = pc - natural;
    diff = ((diff + 18) % 12) - 6; // -6..+5
    const octAdjust = (pc - natural) < -6 ? 1 : ((pc - natural) > 5 ? -1 : 0);
    const cost = Math.abs(diff);
    // Direction of the key signature decides sharp vs flat spellings.
    const dirBonus = (fifths < 0 ? diff < 0 : diff > 0) ? -0.2 : 0;
    const score = cost + dirBonus;
    if (!best || score < best.score) {
      best = { letter, diff, octAdjust, score };
    }
  }
  const letter = best.letter;
  const alter = best.diff;
  const natural = LETTER_PC[letter];
  const baseOct = Math.floor(m / 12) - 1;
  const octave = natural + alter > pc ? baseOct - 1 : baseOct;
  const drawn = alter - diatonic[letter];
  return {
    letter, alter, octave, drawn,
    step: octave * 7 + LETTERS.indexOf(letter),
    name: letter + accidentalText(alter) + octave
  };
}

export function accidentalText(alter) {
  if (alter === 0) return '';
  if (alter > 0) return '#'.repeat(alter);
  return 'b'.repeat(-alter);
}

/** Solfège (movable do) label for a written pitch inside a key. */
const SOLFEGE = { C: '도', D: '레', E: '미', F: '파', G: '솔', A: '라', B: '시' };

/** Label text for the beginner helper row: solfège (도레미), numbers (1-7) or note names (C D E). */
export function noteLabel(sp, tonic = 'C', mode = 'solfege') {
  const tonicLetter = (parsePitchName(tonic) || { letter: 'C' }).letter;
  const tonicIdx = LETTERS.indexOf(tonicLetter);
  const letterIdx = LETTERS.indexOf(sp.letter);
  const deg = ((letterIdx - tonicIdx) % 7 + 7) % 7;
  const scaleAlter = keyAlterations(fifthsFor(tonic, 'major'))[sp.letter];
  const diff = sp.alter - scaleAlter;
  if (mode === 'name') return sp.letter + accidentalText(sp.alter);
  if (mode === 'number') return String(deg + 1) + (diff > 0 ? '♯' : diff < 0 ? '♭' : '');
  const solfege = ['도', '레', '미', '파', '솔', '라', '시'][deg];
  return solfege + (diff > 0 ? '♯' : diff < 0 ? '♭' : '');
}

export const DURATIONS = [
  { ticks: 192, type: 'whole', dots: 0, label: '온음표' },
  { ticks: 144, type: 'half', dots: 1, label: '점2분음표' },
  { ticks: 96, type: 'half', dots: 0, label: '2분음표' },
  { ticks: 72, type: 'quarter', dots: 1, label: '점4분음표' },
  { ticks: 48, type: 'quarter', dots: 0, label: '4분음표' },
  { ticks: 36, type: 'eighth', dots: 1, label: '점8분음표' },
  { ticks: 24, type: 'eighth', dots: 0, label: '8분음표' },
  { ticks: 16, type: 'eighth', dots: 0, tuplet: 3, label: '8분3연음' },
  { ticks: 12, type: '16th', dots: 0, label: '16분음표' },
  { ticks: 8, type: '16th', dots: 0, tuplet: 3, label: '16분3연음' },
  { ticks: 6, type: '16th', dots: 0, tuplet: 6, label: '16분6연음' }
];

export const RESTS = [
  { ticks: 192, type: 'whole', dots: 0 },
  { ticks: 144, type: 'half', dots: 1 },
  { ticks: 96, type: 'half', dots: 0 },
  { ticks: 72, type: 'quarter', dots: 1 },
  { ticks: 48, type: 'quarter', dots: 0 },
  { ticks: 36, type: 'eighth', dots: 1 },
  { ticks: 24, type: 'eighth', dots: 0 },
  { ticks: 12, type: '16th', dots: 0 },
  { ticks: 8, type: '16th', dots: 0, tuplet: 3 }
];

export function durationGlyph(ticks) {
  return DURATIONS.find(d => d.ticks === ticks) || null;
}

export function restGlyph(ticks) {
  return RESTS.find(d => d.ticks === ticks) || null;
}

export function nearestDuration(ticks) {
  let best = RESTS[RESTS.length - 1];
  let bestD = Infinity;
  for (const d of RESTS) {
    const diff = Math.abs(d.ticks - ticks);
    if (diff < bestD) { bestD = diff; best = d; }
  }
  return best;
}

/** Longest standard rest/value not exceeding `ticks`. */
export function largestValueAtMost(ticks, list = RESTS) {
  let best = null;
  for (const d of list) {
    if (d.ticks <= ticks && (!best || d.ticks > best.ticks)) best = d;
  }
  return best || list[list.length - 1];
}

/** Split a duration into standard note values (largest first). */
export function splitDuration(ticks, list = DURATIONS) {
  const out = [];
  let left = Math.max(0, Math.round(ticks));
  let guard = 0;
  while (left > 0 && guard++ < 64) {
    const d = largestValueAtMost(left, list);
    out.push(d);
    left -= d.ticks;
  }
  return out;
}

export function measureTicks(timeSig) {
  const [num, den] = String(timeSig || '4/4').split('/').map(Number);
  const beatTicks = TICKS_WHOLE / den;
  return Math.round(num * beatTicks);
}

export function beatUnitTicks(timeSig) {
  const den = Number(String(timeSig || '4/4').split('/')[1]) || 4;
  return TICKS_WHOLE / den;
}

export function beatTicksForBpm(bpm, timeSig = '4/4') {
  // Seconds per beat; the beat is the denominator unit (quarter in 4/4, eighth in 6/8).
  return 60 / bpm * (4 / (Number(String(timeSig).split('/')[1]) || 4));
}

/** Nearest absolute pitch with a given pitch class. */
export function nearestPitchWithPc(midi, pc) {
  const base = Math.round(midi);
  const cur = ((base % 12) + 12) % 12;
  let diff = pc - cur;
  if (diff > 6) diff -= 12;
  if (diff < -6) diff += 12;
  return base + diff;
}

export function keyLabel(tonic, mode) {
  return `${tonic} ${mode === 'minor' ? '단조' : '장조'}`;
}

export function keySignatureGlyphs(fifths) {
  const out = [];
  if (fifths > 0) {
    for (let i = 0; i < Math.min(7, fifths); i++) out.push({ letter: SHARP_ORDER[i], kind: 'sharp' });
  } else if (fifths < 0) {
    for (let i = 0; i < Math.min(7, -fifths); i++) out.push({ letter: FLAT_ORDER[i], kind: 'flat' });
  }
  return out;
}

/** Salt used for deterministic note ids in tests. */
let idCounter = 0;
export function makeId(prefix = 'n') {
  idCounter += 1;
  return `${prefix}${Date.now().toString(36)}${idCounter.toString(36)}`;
}
