import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMidi, buildMusicXML, buildProjectJSON, parseProjectJSON, typeInfo } from '../web/js/export.js';
import { createProject } from '../web/js/project.js';
import { fifthsFor } from '../web/js/theory.js';

function sampleProject() {
  const p = createProject({ title: '작은 별', lyricist: '전래동요', composer: '작곡가', tonic: 'C', mode: 'major', bpm: 96, timeSig: '4/4' });
  p.notes = [
    { id: 'a', relSemi: 0, dur: 48, lyric: '반', rest: false, tie: false },
    { id: 'b', relSemi: 0, dur: 48, lyric: '짝', rest: false, tie: false },
    { id: 'c', relSemi: 7, dur: 96, lyric: '반짝', rest: false, tie: false },
    { id: 'd', relSemi: 5, dur: 48, lyric: '작', rest: false, tie: false },
    { id: 'e', relSemi: 4, dur: 48, lyric: '은', rest: false, tie: false },
    { id: 'f', relSemi: 2, dur: 96, lyric: '별', rest: false, tie: false },
    { id: 'g', relSemi: 0, dur: 96, lyric: '', rest: false, tie: false },
    { id: 'r1', rest: true, dur: 96, lyric: '' },
    { id: 'h', relSemi: 9, dur: 48, lyric: '', rest: false, tie: false },
    { id: 'r2', rest: true, dur: 144, lyric: '' }
  ];
  return p;
}

function readVarInt(bytes, offset) {
  let value = 0;
  let pos = offset;
  while (true) {
    const b = bytes[pos++];
    value = (value << 7) | (b & 0x7f);
    if (!(b & 0x80)) break;
  }
  return { value, next: pos };
}

test('MIDI file has a valid header, tempo and matching note count', () => {
  const project = sampleProject();
  const bytes = buildMidi(project);
  const str = (o, n) => String.fromCharCode(...bytes.slice(o, o + n));
  assert.equal(str(0, 4), 'MThd');
  assert.equal(bytes[9], 0); // format 0
  assert.equal(bytes[11], 1); // one track
  const division = (bytes[12] << 8) | bytes[13];
  assert.equal(division, 480);
  assert.equal(str(14, 4), 'MTrk');
  const trackLen = (bytes[18] << 24) | (bytes[19] << 16) | (bytes[20] << 8) | bytes[21];
  assert.equal(trackLen, bytes.length - 22);

  // walk the track
  let pos = 22;
  let time = 0;
  let noteOns = 0;
  let tempo = 0;
  let keySig = null;
  let lyrics = 0;
  let endOfTrack = false;
  while (pos < bytes.length) {
    const dt = readVarInt(bytes, pos);
    time += dt.value;
    pos = dt.next;
    const status = bytes[pos];
    if (status === 0xff) {
      const type = bytes[pos + 1];
      const len = bytes[pos + 2];
      if (type === 0x51) {
        tempo = (bytes[pos + 3] << 16) | (bytes[pos + 4] << 8) | bytes[pos + 5];
      }
      if (type === 0x59) keySig = bytes[pos + 3];
      if (type === 0x05) lyrics++;
      if (type === 0x2f) endOfTrack = true;
      pos += 3 + len;
    } else if ((status & 0xf0) === 0x90) {
      noteOns++;
      pos += 3;
    } else if ((status & 0xf0) === 0x80) {
      pos += 3;
    } else if ((status & 0xf0) === 0xc0) {
      pos += 2;
    } else {
      assert.fail('unexpected MIDI event 0x' + status.toString(16));
    }
  }
  assert.equal(noteOns, 8, 'eight sounding notes');
  assert.equal(tempo, Math.round(60000000 / 96));
  assert.equal(keySig, 0);
  assert.equal(lyrics, 6);
  assert.ok(endOfTrack);
});

test('MIDI reflects a transposed key', () => {
  const project = sampleProject();
  project.tonic = 'G';
  project.mode = 'major';
  project.baseMidi = 67;
  const bytes = buildMidi(project);
  let pos = 22;
  let keySig = null;
  let firstNote = null;
  while (pos < bytes.length) {
    const dt = readVarInt(bytes, pos);
    pos = dt.next;
    const status = bytes[pos];
    if (status === 0xff) {
      const type = bytes[pos + 1];
      const len = bytes[pos + 2];
      if (type === 0x59) keySig = bytes[pos + 3];
      if (type === 0x2f) break;
      pos += 3 + len;
    } else if ((status & 0xf0) === 0x90) {
      if (firstNote == null) firstNote = bytes[pos + 1];
      pos += 3;
    } else if ((status & 0xf0) === 0x80) pos += 3;
    else pos += 2;
  }
  assert.equal(keySig, 1);
  assert.equal(firstNote, 67);
});

function xmlBalanced(xml) {
  const stack = [];
  const re = /<\/?([a-zA-Z][\w:.-]*)([^>]*?)(\/?)>/g;
  let m;
  let rootCount = 0;
  while ((m = re.exec(xml))) {
    const [full, name, , selfClose] = m;
    if (full.startsWith('<?') || full.startsWith('<!')) continue;
    if (full.startsWith('</')) {
      const top = stack.pop();
      if (top !== name) return false;
    } else if (!selfClose) {
      stack.push(name);
      if (name === 'score-partwise') rootCount++;
    }
  }
  return stack.length === 0 && rootCount === 1;
}

test('MusicXML is well-formed and complete', () => {
  const project = sampleProject();
  const xml = buildMusicXML(project);
  assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
  assert.ok(xmlBalanced(xml), 'tags balance');
  assert.match(xml, /<score-partwise version="4.0">/);
  assert.match(xml, /<divisions>48<\/divisions>/);
  assert.match(xml, /<fifths>0<\/fifths>/);
  assert.match(xml, /<beats>4<\/beats><beat-type>4<\/beat-type>/);
  assert.match(xml, /<clef><sign>G<\/sign><line>2<\/line><\/clef>/);
  assert.equal((xml.match(/<measure number=/g) || []).length, 4);
  assert.match(xml, /<step>C<\/step>/);
  assert.match(xml, /<step>G<\/step>/);
  assert.match(xml, /<lyric number="1"><syllabic>single<\/syllabic><text>반짝<\/text><\/lyric>/);
  assert.match(xml, /<rest\/>/);
  assert.match(xml, /<work-title>작은 별<\/work-title>/);
  assert.match(xml, /<creator type="lyricist">전래동요<\/creator>/);
  assert.equal((xml.match(/<note>/g) || []).length, project.notes.length);
});

test('MusicXML writes sharps for a sharp key and flats for a flat key', () => {
  const g = sampleProject();
  g.tonic = 'G';
  g.mode = 'major';
  g.baseMidi = 67; // F#4 in the melody? relSemi 5 => C5
  const gx = buildMusicXML(g);
  assert.match(gx, /<fifths>1<\/fifths>/);
  const eb = sampleProject();
  eb.tonic = 'Eb';
  eb.mode = 'major';
  eb.baseMidi = 63;
  const ex = buildMusicXML(eb);
  assert.match(ex, /<fifths>-3<\/fifths>/);
  assert.match(ex, /<alter>-1<\/alter>/, 'Eb major spells flat notes');
});

test('dotted and tuplet durations map to MusicXML types', () => {
  assert.deepEqual(typeInfo(72), { type: 'quarter', dots: 1 });
  assert.equal(typeInfo(16).tuplet[0], 3);
  const p = createProject();
  p.notes = [
    { id: 'x', relSemi: 0, dur: 72, lyric: '' },
    { id: 'y', relSemi: 2, dur: 16, lyric: '' },
    { id: 'z', relSemi: 4, dur: 8, lyric: '' },
    { id: 'r', rest: true, dur: 96, lyric: '' }
  ];
  const xml = buildMusicXML(p);
  assert.ok(xmlBalanced(xml));
  assert.match(xml, /<dot\/>/);
  assert.match(xml, /<time-modification><actual-notes>3<\/actual-notes>/);
});

test('MusicXML writes tie start and stop across a bar line', () => {
  const p = createProject({ tonic: 'C', mode: 'major', bpm: 96, timeSig: '4/4' });
  p.notes = [
    { id: 'a', relSemi: 0, dur: 48, lyric: '가', rest: false },
    { id: 'b', relSemi: 2, dur: 48, lyric: '나', rest: false },
    { id: 'c', relSemi: 4, dur: 144, lyric: '다', rest: false, tie: true },
    { id: 'd', relSemi: 4, dur: 48, lyric: '', rest: false },
    { id: 'e', relSemi: 7, dur: 96, lyric: '라', rest: false },
    { id: 'r', rest: true, dur: 96, lyric: '' }
  ];
  const xml = buildMusicXML(p);
  assert.ok(xmlBalanced(xml));
  assert.match(xml, /<tie type="start"\/>/);
  assert.match(xml, /<tie type="stop"\/>/);
  assert.equal((xml.match(/<tie type="start"\/>/g) || []).length, (xml.match(/<tie type="stop"\/>/g) || []).length);
  const durations = [...xml.matchAll(/<duration>(\d+)<\/duration>/g)].map(m => Number(m[1]));
  assert.equal(durations.reduce((a, b) => a + b, 0), 480);
});

test('project JSON round-trips', () => {
  const project = sampleProject();
  const json = buildProjectJSON(project);
  const parsed = parseProjectJSON(json);
  assert.equal(parsed.title, '작은 별');
  assert.equal(parsed.notes.length, project.notes.length);
  assert.equal(parsed.app, 'hummer-and-summer');
  assert.equal(parsed.audio, undefined);
});
