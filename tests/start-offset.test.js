import test from 'node:test';
import assert from 'node:assert/strict';
import { requantizeNotes, offsetLabel, startSteps, clampOffset, currentLyrics } from '../web/js/reflow.js';
import { noteStarts, totalTicks } from '../web/js/quantize.js';
import { buildMeasures, layoutScore } from '../web/js/notation.js';
import { buildMusicXML } from '../web/js/export.js';
import { createProject } from '../web/js/project.js';
import { Editor } from '../web/js/editor.js';
import { measureTicks } from '../web/js/theory.js';

const BPM = 100;
const SPB = 60 / BPM;

/** Eight quarter notes sung from 0.5s, with a breath/lead-in noise before it. */
function humProject() {
  const notes = [60, 62, 64, 65, 67, 69, 71, 72];
  const events = [
    { start: 0.12, dur: 0.06, midi: 48 }, // a thump picked up as a low blip-free event
    ...notes.map((midi, i) => ({ start: 0.5 + i * SPB, dur: SPB * 0.95, midi }))
  ];
  const project = createProject({ bpm: BPM });
  project.baseMidi = 60;
  project.raw = { version: 1, events, cut: 0, analyzedAt: 0 };
  return { project, notes };
}

/** [{midi, tick}] of the sounding notes, with tied continuations merged. */
function sounding(notes) {
  const starts = noteStarts(notes);
  const out = [];
  notes.forEach((n, i) => {
    if (n.rest) return;
    const midi = n.midi !== undefined ? n.midi : n.relSemi + 60;
    const prev = notes[i - 1];
    const prevMidi = prev && !prev.rest ? (prev.midi !== undefined ? prev.midi : prev.relSemi + 60) : null;
    if (prev && prev.tie && prevMidi === midi) return;
    out.push({ midi, tick: starts[i] });
  });
  return out;
}

function barStarts(timeSig = '4/4', pickup = 0, count = 6) {
  const bar = measureTicks(timeSig);
  const out = [];
  let p = pickup;
  out.push(0);
  for (let i = 0; i < count; i++) {
    p = (i === 0 ? (pickup || bar) : p + bar);
    out.push(p);
  }
  return out;
}

test('start offset labels read like a musician would say them', () => {
  assert.equal(offsetLabel(0, '4/4'), '정박 시작');
  assert.equal(offsetLabel(96, '4/4'), '반마디(2박) 일찍 시작');
  assert.equal(offsetLabel(48, '4/4'), '1박 일찍 시작');
  assert.equal(offsetLabel(24, '4/4'), '반박 일찍 시작');
  assert.equal(offsetLabel(-48, '4/4'), '1박 늦게 시작');
  assert.equal(offsetLabel(-96, '4/4'), '반마디(2박) 늦게 시작');
  assert.equal(offsetLabel(72, '3/4'), '반마디(1.5박) 일찍 시작');
});

test('offset steps follow the metre and stay inside half a bar', () => {
  assert.deepEqual(startSteps('4/4'), [-96, -48, -24, 0, 24, 48, 96]);
  assert.deepEqual(startSteps('3/4'), [-72, -48, -24, 0, 24, 48, 72]);
  assert.ok(startSteps('6/8').every(v => Math.abs(v) <= measureTicks('6/8') / 2));
  assert.equal(clampOffset(500, '4/4'), 96);
  assert.equal(clampOffset(-500, '4/4'), -96);
});

test('a half-bar pickup puts the intended downbeat exactly on bar 2 beat 1', () => {
  const { project } = humProject();
  const clean = { ...project, raw: { ...project.raw, events: project.raw.events.slice(1) } };
  // Without an offset every note starts on beat 1: the phrase sits on the wrong beat.
  const flat = requantizeNotes(clean, { offsetTicks: 0 });
  const flatNotes = sounding(flat.notes);
  assert.equal(flatNotes[0].tick, 0);
  assert.equal(flatNotes[2].tick, 96, 'the strong note falls on beat 3');

  // "반마디 일찍 시작": the first two beats become a 못갖춘마디, so the same note
  // lands right after the first bar line.
  const pick = requantizeNotes(clean, { offsetTicks: 96 });
  const pickNotes = sounding(pick.notes);
  assert.equal(pick.pickupTicks, 96);
  assert.equal(pickNotes[0].tick, 0);
  assert.equal(pickNotes[2].tick, 96, 'the strong note is still at tick 96 …');
  const measures = buildMeasures(pick.notes, '4/4', { pickupTicks: pick.pickupTicks });
  assert.equal(measures[0].length, 96, 'first measure is a half-bar pickup');
  assert.equal(measures[1].start, 96, 'bar 2 starts on the strong note');
  assert.equal(measures.length, 3, '96 + 192 + 192 covers the phrase');
});

test('offset −1박 fills the front of the first measure with rests', () => {
  const { project } = humProject();
  const clean = { ...project, raw: { ...project.raw, events: project.raw.events.slice(1) } };
  const res = requantizeNotes(clean, { offsetTicks: -48 });
  assert.equal(res.leadTicks, 48);
  assert.equal(res.pickupTicks, 0);
  assert.equal(res.notes[0].rest, true, 'melody starts with a rest');
  assert.equal(res.notes[0].dur, 48);
  const notes = sounding(res.notes);
  assert.equal(notes[0].tick, 48, 'the first sung note sits on beat 2');
  assert.equal(notes[2].tick, 144);
  assert.equal(totalTicks(res.notes) % measureTicks('4/4'), 0);
});

test('offset −반마디 leaves two beats of rest before the phrase', () => {
  const { project } = humProject();
  const clean = { ...project, raw: { ...project.raw, events: project.raw.events.slice(1) } };
  const res = requantizeNotes(clean, { offsetTicks: -96 });
  assert.equal(res.notes[0].rest, true);
  assert.equal(res.notes[0].dur, 96, 'a half-note rest opens the score');
  assert.equal(sounding(res.notes)[0].tick, 96);
});

test('offset +반박 gives a half-beat anacrusis and ties the note across its bar line', () => {
  const { project } = humProject();
  const clean = { ...project, raw: { ...project.raw, events: project.raw.events.slice(1) } };
  const res = requantizeNotes(clean, { offsetTicks: 24 });
  assert.equal(res.pickupTicks, 24);
  const measures = buildMeasures(res.notes, '4/4', { pickupTicks: 24 });
  assert.equal(measures[0].length, 24, 'the pickup measure is one eighth long');
  assert.equal(measures[0].items[0].dur, 24, 'the first note is clipped at the bar line');
  assert.equal(measures[0].items[0].note.tie, true, 'and tied into the next measure');
  assert.equal(measures[1].start, 24);
});

test('"이 음을 1마디 1박으로" cuts the notes before the selection', () => {
  const { project, notes } = humProject();
  const res = requantizeNotes(project, { cutIndex: 4, offsetTicks: 0 });
  assert.equal(res.cutIndex, 4, 'raw cut index follows the chosen note');
  const got = sounding(res.notes);
  assert.equal(got[0].tick, 0);
  assert.equal(got[0].midi, notes[3], 'the selected note becomes the first note');
  assert.equal(got.length, notes.length - 3, 'the earlier notes are dropped');
  assert.equal(res.notes[0].src, 4, 'the note keeps a pointer back to its raw event');
});

test('the start point survives a re-flow: same cut, different offset', () => {
  const { project } = humProject();
  const first = requantizeNotes(project, { cutIndex: 2, offsetTicks: 0 });
  const second = requantizeNotes(project, { cutIndex: first.cutIndex, offsetTicks: -48 });
  assert.equal(second.cutIndex, first.cutIndex);
  const a = sounding(first.notes);
  const b = sounding(second.notes);
  assert.deepEqual(a.map(n => n.midi), b.map(n => n.midi));
  assert.equal(b[0].tick - a[0].tick, 48, 'the whole melody moved one beat later');
});

test('lyrics stay on the same notes when the start point moves', () => {
  const { project } = humProject();
  const first = requantizeNotes(project, { cutIndex: 0, offsetTicks: 0 });
  const withLyrics = { ...project, notes: first.notes };
  const lyrics = ['반', '짝', '반', '짝', '작', '은', '별', '이'];
  let i = 0;
  withLyrics.notes = first.notes.map(n => (n.rest ? n : { ...n, lyric: lyrics[i++] }));
  const saved = currentLyrics(withLyrics);
  const moved = requantizeNotes(withLyrics, { cutIndex: 0, offsetTicks: 96, lyrics: saved });
  const sung = moved.notes.filter(n => !n.rest);
  assert.deepEqual(sung.map(n => n.lyric), lyrics);
});

test('BPM change re-fits the raw notes to the new tempo', () => {
  const { project } = humProject();
  const slow = requantizeNotes(project, { bpm: 100, offsetTicks: 0 });
  const fast = requantizeNotes(project, { bpm: 150, offsetTicks: 0 });
  // The same 0.6 s notes are worth more beats at a faster tempo, so the melody
  // now fills quarter notes instead of eighths.
  assert.ok(totalTicks(fast.notes) > totalTicks(slow.notes) * 1.3,
    `${totalTicks(slow.notes)} -> ${totalTicks(fast.notes)}`);
  assert.deepEqual(sounding(fast.notes).map(n => n.midi), sounding(slow.notes).map(n => n.midi));
});

test('a tie continuation does not repeat the lyric', () => {
  const { project } = humProject();
  const lyrics = ['반', '짝', '반', '짝', '작', '은', '별', '이'];
  const res = requantizeNotes(project, { offsetTicks: 24, lyrics });
  const sung = res.notes.filter(n => !n.rest);
  const continuations = sung.filter((n, i) => sung[i - 1] && sung[i - 1].tie && sung[i - 1].src === n.src);
  assert.ok(continuations.length >= 1, 'the pick-up splits a note across the bar line');
  assert.ok(continuations.every(n => n.lyric === ''), 'tied halves stay silent');
  assert.deepEqual(sung.filter(n => n.lyric).map(n => n.lyric), lyrics);
});

test('the pickup measure is drawn and exported as an anacrusis', () => {
  const { project } = humProject();
  const res = requantizeNotes(project, { cutIndex: 1, offsetTicks: 96 });
  project.notes = res.notes;
  project.startOffset = res.offsetTicks;
  const layout = layoutScore(project, { width: 800, space: 10 });
  assert.equal(layout.pickupTicks, 96);
  assert.equal(layout.totalMeasures, 3);

  const xml = buildMusicXML(project);
  assert.ok(/<measure number="0" implicit="yes">/.test(xml), 'MusicXML marks the pickup measure');
  assert.ok(/<measure number="1">/.test(xml));
});

test('editing keeps the pickup alignment', () => {
  const { project } = humProject();
  const res = requantizeNotes(project, { cutIndex: 1, offsetTicks: 96 });
  const editor = new Editor({ ...project, notes: res.notes, startOffset: res.offsetTicks });
  editor.selectedId = editor.project.notes.find(n => !n.rest).id;
  editor.pushHistory();
  editor.deleteSelected();
  assert.equal(totalTicks(editor.project.notes) % measureTicks('4/4'), 96,
    'the phrase still ends a half bar into a measure');
  editor.undo();
  assert.equal(editor.project.startOffset, 96, 'undo keeps the start offset');
});
