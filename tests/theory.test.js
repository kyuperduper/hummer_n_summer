import test from 'node:test';
import assert from 'node:assert/strict';
import {
  spell, fifthsFor, keyAlterations, midiOf, measureTicks, nearestPitchWithPc,
  DURATIONS, splitDuration, noteLabel, midiToName, parsePitchName
} from '../web/js/theory.js';

test('key signatures follow the circle of fifths', () => {
  assert.equal(fifthsFor('C', 'major'), 0);
  assert.equal(fifthsFor('G', 'major'), 1);
  assert.equal(fifthsFor('F', 'major'), -1);
  assert.equal(fifthsFor('Eb', 'major'), -3);
  assert.equal(fifthsFor('A', 'minor'), 0);
  assert.equal(fifthsFor('E', 'minor'), 1);
  assert.equal(fifthsFor('C', 'minor'), -3);
  assert.deepEqual(keyAlterations(2), { C: 1, D: 0, E: 0, F: 1, G: 0, A: 0, B: 0 });
  assert.deepEqual(keyAlterations(-2), { C: 0, D: 0, E: -1, F: 0, G: 0, A: 0, B: -1 });
});

test('spelling respects the key signature and draws only needed accidentals', () => {
  const gMajor = fifthsFor('G', 'major');
  const fSharp = spell(midiOf('F', 1, 5), gMajor); // F#5, in the signature
  assert.equal(fSharp.letter, 'F');
  assert.equal(fSharp.alter, 1);
  assert.equal(fSharp.drawn, 0);
  assert.equal(fSharp.name, 'F#5');

  const fNatural = spell(midiOf('F', 0, 5), gMajor);
  assert.equal(fNatural.letter, 'F');
  assert.equal(fNatural.drawn, -1);

  const fMajor = fifthsFor('F', 'major');
  const bb = spell(midiOf('B', -1, 4), fMajor);
  assert.equal(bb.name, 'Bb4');
  assert.equal(bb.drawn, 0);

  const cMajor = 0;
  const gSharp = spell(midiOf('G', 1, 4), cMajor);
  assert.equal(gSharp.letter, 'G');
  assert.equal(gSharp.drawn, 1);
  // In C major chromatic pitches are spelled with sharps; in flat keys with flats.
  assert.equal(spell(63, 0).name, 'D#4');
  const bbMajor = fifthsFor('Bb', 'major');
  const eFlat = spell(midiOf('E', -1, 4), bbMajor);
  assert.equal(eFlat.name, 'Eb4');
  assert.equal(eFlat.drawn, 0);
});

test('diatonic notes in sharp keys are written without accidentals', () => {
  const dMajor = fifthsFor('D', 'major');
  // D major scale: D E F# G A B C#
  const scale = [62, 64, 66, 67, 69, 71, 73];
  const spelled = scale.map(m => spell(m, dMajor));
  assert.deepEqual(spelled.map(s => s.name), ['D4', 'E4', 'F#4', 'G4', 'A4', 'B4', 'C#5']);
  assert.ok(spelled.every(s => s.drawn === 0));
});

test('transposition to a new key keeps relative semitones and moves the base', () => {
  const rel = [0, 2, 4, 5, 7, 9, 11, 12];
  const baseC = midiOf('C', 0, 4);
  const baseG = nearestPitchWithPc(baseC, 7);
  const inC = rel.map(r => baseC + r);
  const inG = rel.map(r => baseG + r);
  assert.ok(inG.every((m, i) => m - inC[i] === baseG - baseC));
  // Eb is a minor third below C4
  const baseEb = nearestPitchWithPc(baseC, 3);
  assert.equal(baseEb, 63);
  assert.deepEqual(rel.map(r => baseEb + r - (baseC + r)), rel.map(() => 3));
});

test('bar lengths and beat grids', () => {
  assert.equal(measureTicks('4/4'), 192);
  assert.equal(measureTicks('3/4'), 144);
  assert.equal(measureTicks('6/8'), 144);
  assert.equal(measureTicks('2/4'), 96);
});

test('durations split into printable values', () => {
  const parts = splitDuration(132); // dotted half does not fit -> half + eighth? 96 + 36
  assert.equal(parts.reduce((a, p) => a + p.ticks, 0), 132);
  assert.ok(parts.length >= 1);
  const all = splitDuration(192 * 2 + 24);
  assert.equal(all.reduce((a, p) => a + p.ticks, 0), 408);
  assert.ok(DURATIONS.some(d => d.ticks === 36));
});

test('beginner labels: solfège, numbers, note names', () => {
  const gMajor = fifthsFor('G', 'major');
  const a4 = spell(69, gMajor);
  assert.equal(noteLabel(a4, 'G', 'solfege'), '레');
  assert.equal(noteLabel(a4, 'G', 'number'), '2');
  assert.equal(noteLabel(a4, 'G', 'name'), 'A');
  const fSharp = spell(66, gMajor);
  assert.equal(noteLabel(fSharp, 'G', 'number'), '7');
  const cMajor = spell(60, 0);
  assert.equal(noteLabel(cMajor, 'C', 'solfege'), '도');
});

test('midi names and pitch parsing', () => {
  assert.equal(midiToName(60), 'C4');
  assert.equal(midiToName(69), 'A4');
  assert.equal(parsePitchName('Bb').pc, 10);
  assert.equal(midiOf('C', 0, 4), 60);
});
