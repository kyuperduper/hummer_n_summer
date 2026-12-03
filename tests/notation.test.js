import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMeasures, layoutScore, absMidiOf, signatureWidth } from '../web/js/notation.js';
import { createProject } from '../web/js/project.js';
import { Editor } from '../web/js/editor.js';
import { distributeLyrics, syllables, applyLyrics } from '../web/js/lyrics.js';

function melodyProject() {
  const p = createProject();
  p.notes = [
    { id: 'a', relSemi: 0, dur: 48, lyric: '반', rest: false },
    { id: 'b', relSemi: 0, dur: 48, lyric: '짝', rest: false },
    { id: 'c', relSemi: 7, dur: 96, lyric: '반짝', rest: false },
    { id: 'd', relSemi: 5, dur: 48, lyric: '작', rest: false },
    { id: 'e', relSemi: 4, dur: 48, lyric: '은', rest: false },
    { id: 'f', relSemi: 2, dur: 48, lyric: '별', rest: false },
    { id: 'g', relSemi: 0, dur: 96, lyric: '이', rest: false }
  ];
  return p;
}

test('measures split a note sequence at bar lines', () => {
  const p = melodyProject();
  const measures = buildMeasures(p.notes, '4/4');
  assert.equal(measures.length, 3);
  assert.equal(measures[0].items.length, 3);
  assert.equal(measures[1].items.length, 4);
  assert.equal(measures[2].items.length, 1);
  const total = measures.reduce((a, m) => a + m.items.reduce((x, i) => x + i.dur, 0), 0);
  assert.equal(total, 432);
});

test('3/4 and 6/8 measures use the right bar length', () => {
  const p = melodyProject();
  assert.equal(buildMeasures(p.notes, '3/4').length, 3);
  assert.equal(buildMeasures(p.notes, '6/8').length, 3);
});

test('layout breaks a long song into systems that fit the width', () => {
  const p = melodyProject();
  p.notes = [];
  for (let i = 0; i < 24; i++) {
    p.notes.push({ id: 'n' + i, relSemi: i % 7, dur: 48, lyric: '', rest: false });
  }
  const layout = layoutScore(p, { width: 360, space: 8 });
  assert.ok(layout.systems.length >= 2);
  assert.ok(layout.systems.every(sys => sys.trackWidth <= 360));
  assert.equal(layout.totalMeasures, 6);
});

test('layout width honours the requested width', () => {
  const layout = layoutScore(melodyProject(), { width: 800, space: 10 });
  assert.equal(layout.width, 800);
  assert.ok(layout.height > 0);
});

test('key signatures change with the key', () => {
  const p = melodyProject();
  p.tonic = 'G';
  p.mode = 'major';
  let layout = layoutScore(p, { width: 800, space: 9 });
  assert.equal(layout.keyGlyphs.length, 1);
  p.tonic = 'Eb';
  p.mode = 'major';
  layout = layoutScore(p, { width: 800, space: 9 });
  assert.equal(layout.keyGlyphs.length, 3);
  assert.ok(layout.keyGlyphs.every(g => g.kind === 'flat'));
  p.tonic = 'A';
  p.mode = 'minor';
  layout = layoutScore(p, { width: 800, space: 9 });
  assert.equal(layout.keyGlyphs.length, 0);
});

test('octave shift and key move sounding pitches together', () => {
  const p = melodyProject();
  const note = p.notes[2];
  assert.equal(absMidiOf(p, note), 67);
  p.baseMidi = 63; // Eb
  assert.equal(absMidiOf(p, note), 70);
  p.octaveShift = 1;
  assert.equal(absMidiOf(p, note), 82);
});

test('signature width grows with the number of accidentals', () => {
  const p = melodyProject();
  const c = signatureWidth(p, 9);
  p.tonic = 'C#';
  p.mode = 'major';
  const cs = signatureWidth(p, 9);
  assert.ok(cs > c);
});

/* --------------------------------- lyrics -------------------------------- */

test('lyrics split into words or syllables', () => {
  assert.deepEqual(distributeLyrics('작은 별이 빛나요', 3, 'word'), ['작은', '별이', '빛나요']);
  assert.deepEqual(distributeLyrics('작은 별이 빛나요', 3, 'syllable'), ['작', '은', '별']);
  assert.deepEqual(syllables('작은 별이'), ['작', '은', '별', '이']);
  assert.deepEqual(syllables('hello world'), ['hel', 'lo', 'world']);
  const filled = distributeLyrics('작은 별이 빛나요', 9, 'syllable');
  assert.deepEqual(filled, ['작', '은', '별', '이', '빛', '나', '요', '', '']);
});

test('applyLyrics fills notes from a start index and skips rests', () => {
  const notes = [
    { id: 'r', rest: true, dur: 48, lyric: '' },
    { id: 'a', rest: false, dur: 48, lyric: '' },
    { id: 'b', rest: false, dur: 48, lyric: '' },
    { id: 'c', rest: false, dur: 48, lyric: '' }
  ];
  applyLyrics(notes, '도 레 미', 'word');
  assert.deepEqual(notes.map(n => n.lyric), ['', '도', '레', '미']);
  applyLyrics(notes, '솔', 'word', 2);
  assert.deepEqual(notes.map(n => n.lyric), ['', '도', '솔', '미']);
});

/* --------------------------------- editor -------------------------------- */

test('editor transpose, undo and redo', () => {
  const p = melodyProject();
  const ed = new Editor(p);
  ed.select('a');
  ed.transposed(2);
  assert.equal(ed.project.notes[0].relSemi, 2);
  ed.transposed(-5);
  assert.equal(ed.project.notes[0].relSemi, -3);
  ed.undo();
  assert.equal(ed.project.notes[0].relSemi, 2);
  ed.undo();
  assert.equal(ed.project.notes[0].relSemi, 0);
  ed.redo();
  assert.equal(ed.project.notes[0].relSemi, 2);
});

test('duration changes stay inside bars and pad the final bar', () => {
  const p = melodyProject();
  const ed = new Editor(p);
  ed.select('a');
  ed.cycleDuration(1);
  assert.equal(ed.project.notes[0].dur, 72);
  assert.equal(ed.project.notes.reduce((a, n) => a + n.dur, 0) % 192, 0);
  ed.cycleDuration(-1);
  assert.equal(ed.project.notes[0].dur, 48);
});

test('split and join', () => {
  const p = melodyProject();
  const ed = new Editor(p);
  ed.select('c');
  const before = ed.project.notes.length;
  ed.splitSelected();
  assert.ok(ed.project.notes.length > before);
  assert.ok(ed.project.notes.every(n => n.dur > 0));
  ed.select(ed.project.notes[2].id);
  const total = ed.project.notes[2].dur + ed.project.notes[3].dur;
  ed.joinSelected();
  assert.equal(ed.project.notes[2].dur, total);
});

test('rests, adding and deleting notes', () => {
  const p = melodyProject();
  const ed = new Editor(p);
  ed.select('b');
  ed.toggleRest();
  assert.equal(ed.project.notes[1].rest, true);
  ed.undo();
  const musicCount = () => ed.project.notes.filter(n => !n.rest).length;
  const count = musicCount();
  ed.select('a');
  ed.addNote();
  const afterAdd = musicCount();
  assert.ok(afterAdd >= count + 1);
  const addedId = ed.selectedId;
  assert.ok(ed.project.notes.some(n => n.id === addedId));
  ed.deleteSelected();
  assert.ok(!ed.project.notes.some(n => n.id === addedId));
});

test('key change keeps intervals and transposes the base', () => {
  const p = melodyProject();
  const ed = new Editor(p);
  const rels = ed.project.notes.map(n => n.relSemi);
  const base = ed.project.baseMidi;
  ed.setKey('G', 'major');
  assert.equal(ed.project.tonic, 'G');
  assert.equal(((ed.project.baseMidi % 12) + 12) % 12, 7);
  assert.deepEqual(ed.project.notes.map(n => n.relSemi), rels);
  assert.notEqual(ed.project.baseMidi, base);
  ed.setKey('Eb', 'major');
  assert.equal(((ed.project.baseMidi % 12) + 12) % 12, 3);
});

test('making a note the tonic re-spells without moving the melody', () => {
  const p = melodyProject();
  const ed = new Editor(p);
  ed.select('c'); // G4 (relSemi 7)
  const soundingBefore = ed.project.notes.map(n => ed.project.baseMidi + n.relSemi);
  assert.ok(ed.makeTonic());
  assert.equal(ed.project.tonic, 'G');
  const soundingAfter = ed.project.notes.map(n => ed.project.baseMidi + n.relSemi);
  assert.deepEqual(soundingAfter, soundingBefore);
  assert.equal(ed.project.notes[2].relSemi, 0);
});

test('bulk lyrics fill from the selected note', () => {
  const p = melodyProject();
  const ed = new Editor(p);
  ed.select('d');
  ed.fillLyrics('작은 별', 'word');
  const notes = ed.project.notes.filter(n => !n.rest);
  const idx = notes.findIndex(n => n.id === 'd');
  assert.equal(notes[idx].lyric, '작은');
  assert.equal(notes[idx + 1].lyric, '별');
});

test('auto octave keeps the melody near the staff', () => {
  const p = createProject();
  p.baseMidi = 48;
  p.notes = [0, 4, 7, 12].map((r, i) => ({ id: 'n' + i, relSemi: r, dur: 48, rest: false, lyric: '' }));
  const ed = new Editor(p);
  ed.autoOctave();
  assert.ok(ed.project.octaveShift >= 1);
  const midis = p.notes.map(n => p.baseMidi + n.relSemi + 12 * p.octaveShift);
  assert.ok(Math.min(...midis) >= 55);
});
