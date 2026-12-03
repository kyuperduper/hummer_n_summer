/* HumScore — MIDI / MusicXML / JSON export (pure functions, testable in Node) */
import {
  fifthsFor, spell, measureTicks, midiOf
} from './theory.js';
import { absMidiOf } from './notation.js';

const TYPE_MAP = {
  192: { type: 'whole', dots: 0 },
  144: { type: 'half', dots: 1 },
  96: { type: 'half', dots: 0 },
  72: { type: 'quarter', dots: 1 },
  48: { type: 'quarter', dots: 0 },
  36: { type: 'eighth', dots: 1 },
  24: { type: 'eighth', dots: 0 },
  16: { type: 'eighth', dots: 0, tuplet: [3, 2] },
  12: { type: '16th', dots: 0 },
  8: { type: '16th', dots: 0, tuplet: [3, 2] },
  6: { type: '16th', dots: 0, tuplet: [6, 4] }
};

export function typeInfo(ticks) {
  return TYPE_MAP[ticks] || { type: 'quarter', dots: 0 };
}

/* --------------------------------- MIDI --------------------------------- */

function vlq(value) {
  let n = Math.max(0, Math.round(value));
  const bytes = [n & 0x7f];
  n >>= 7;
  while (n > 0) {
    bytes.unshift((n & 0x7f) | 0x80);
    n >>= 7;
  }
  return bytes;
}

function meta(type, data) {
  return [0xff, type, ...vlq(data.length), ...data];
}

function textBytes(text) {
  return Array.from(new TextEncoder().encode(String(text || '')));
}

/**
 * Build a Standard MIDI File (format 0) for the melody.
 * @returns {Uint8Array}
 */
export function buildMidi(project) {
  const PPQ = 480;
  const scale = PPQ / 48;
  const events = [];

  events.push({ tick: 0, bytes: meta(0x03, textBytes(project.title || 'HumScore')) });
  const usPerQuarter = Math.round(60000000 / (project.bpm || 96));
  events.push({ tick: 0, bytes: meta(0x51, [(usPerQuarter >> 16) & 0xff, (usPerQuarter >> 8) & 0xff, usPerQuarter & 0xff]) });
  const [num, den] = String(project.timeSig || '4/4').split('/').map(Number);
  const denPow = Math.round(Math.log2(den || 4));
  events.push({ tick: 0, bytes: meta(0x58, [num || 4, denPow, 24, 8]) });
  const fifths = fifthsFor(project.tonic, project.mode);
  events.push({ tick: 0, bytes: meta(0x59, [fifths < 0 ? 256 + fifths : fifths, project.mode === 'minor' ? 1 : 0]) });
  events.push({ tick: 0, bytes: [0xc0, 0] });

  let tick = 0;
  let i = 0;
  while (i < project.notes.length) {
    const note = project.notes[i];
    if (note.rest) {
      tick += note.dur;
      i++;
      continue;
    }
    let dur = note.dur;
    let j = i;
    while (project.notes[j].tie && project.notes[j + 1] && !project.notes[j + 1].rest
      && project.notes[j + 1].relSemi === project.notes[j].relSemi) {
      dur += project.notes[j + 1].dur;
      j++;
    }
    const midi = Math.max(0, Math.min(127, Math.round(absMidiOf(project, note))));
    if (note.lyric) {
      events.push({ tick, bytes: meta(0x05, textBytes(note.lyric)) });
    }
    events.push({ tick, bytes: [0x90, midi, 92] });
    events.push({ tick: tick + dur * scale, bytes: [0x80, midi, 48] });
    tick += dur;
    i = j + 1;
  }

  const endTick = tick;
  events.sort((a, b) => a.tick - b.tick || (a.bytes[0] === 0x80 ? -1 : 1));
  events.push({ tick: endTick, bytes: meta(0x2f, []) });

  const track = [];
  let last = 0;
  for (const ev of events) {
    track.push(...vlq(ev.tick - last), ...ev.bytes);
    last = ev.tick;
  }

  const header = [
    0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6,
    0, 0, 0, 1, (PPQ >> 8) & 0xff, PPQ & 0xff
  ];
  const len = track.length;
  const trackHeader = [0x4d, 0x54, 0x72, 0x6b, (len >> 24) & 0xff, (len >> 16) & 0xff, (len >> 8) & 0xff, len & 0xff];
  return new Uint8Array([...header, ...trackHeader, ...track]);
}

/* ------------------------------- MusicXML ------------------------------- */

function xmlEscape(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Build MusicXML 4.0 score-partwise for the melody.
 */
export function buildMusicXML(project) {
  const fifths = fifthsFor(project.tonic, project.mode);
  const divisions = 48;
  const bar = measureTicks(project.timeSig);
  const [num, den] = String(project.timeSig || '4/4').split('/');

  // Split the sequence into measures while tracking tie chains.
  const pickup = Math.max(0, Math.min(bar - 1, Math.round(project.startOffset || 0)));
  const measures = [];
  let current = [];
  let intoBar = 0;
  let limit = pickup > 0 ? pickup : bar;
  let prevNote = null;
  project.notes.forEach((note, index) => {
    const tieFromPrev = !!(prevNote && !prevNote.rest && !note.rest
      && prevNote.tie && prevNote.relSemi === note.relSemi);
    let dur = note.dur;
    let first = true;
    const rest = !!note.rest;
    while (dur > 0) {
      const take = Math.min(dur, limit - intoBar);
      const next = project.notes[index + 1];
      const sameNext = !rest && next && !next.rest && next.relSemi === note.relSemi;
      current.push({
        note,
        dur: take,
        rest,
        first,
        tieStart: !!(take < dur || (take === dur && note.tie && sameNext)),
        tieStop: !first || tieFromPrev
      });
      intoBar += take;
      dur -= take;
      first = false;
      if (intoBar >= limit) {
        measures.push(current);
        current = [];
        intoBar = 0;
        limit = bar;
      }
    }
    prevNote = note;
  });
  if (current.length) measures.push(current);
  if (!measures.length) measures.push([]);

  const lines = [];
  lines.push('<?xml version="1.0" encoding="UTF-8"?>');
  lines.push('<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">');
  lines.push('<score-partwise version="4.0">');
  if (project.title) lines.push(`  <work><work-title>${xmlEscape(project.title)}</work-title></work>`);
  lines.push('  <identification>');
  if (project.composer) lines.push(`    <creator type="composer">${xmlEscape(project.composer)}</creator>`);
  if (project.lyricist) lines.push(`    <creator type="lyricist">${xmlEscape(project.lyricist)}</creator>`);
  lines.push('    <encoding><software>Hummer &amp; Summer</software><encoding-date>' + new Date().toISOString().slice(0, 10) + '</encoding-date></encoding>');
  lines.push('  </identification>');
  lines.push('  <part-list><score-part id="P1"><part-name>Melody</part-name></score-part></part-list>');
  lines.push('  <part id="P1">');

  measures.forEach((items, mi) => {
    const isPickup = pickup > 0 && mi === 0;
    const number = isPickup ? 0 : (pickup > 0 ? mi : mi + 1);
    lines.push(isPickup ? '    <measure number="0" implicit="yes">' : `    <measure number="${number}">`);
    if (mi === 0) {
      lines.push('      <attributes>');
      lines.push(`        <divisions>${divisions}</divisions>`);
      lines.push(`        <key><fifths>${fifths}</fifths><mode>${project.mode}</mode></key>`);
      lines.push(`        <time><beats>${Number(num)}</beats><beat-type>${Number(den)}</beat-type></time>`);
      lines.push('        <clef><sign>G</sign><line>2</line></clef>');
      lines.push('      </attributes>');
    }
    items.forEach(item => {
      const info = typeInfo(item.dur);
      const tag = item.rest ? 'rest' : 'pitch';
      lines.push('      <note>');
      if (item.rest) {
        lines.push('        <rest/>');
      } else {
        const sp = spell(absMidiOf(project, item.note), fifths);
        const letter = sp.letter;
        const alter = sp.alter;
        const octave = sp.octave;
        lines.push(`        <pitch><step>${letter}</step>${alter ? `<alter>${alter}</alter>` : ''}<octave>${octave}</octave></pitch>`);
      }
      lines.push(`        <duration>${item.dur}</duration>`);
      if (item.tieStop) lines.push('        <tie type="stop"/>');
      if (item.tieStart) lines.push('        <tie type="start"/>');
      lines.push('        <voice>1</voice>');
      lines.push(`        <type>${info.type}</type>`);
      for (let d = 0; d < (info.dots || 0); d++) lines.push('        <dot/>');
      if (info.tuplet) {
        lines.push(`        <time-modification><actual-notes>${info.tuplet[0]}</actual-notes><normal-notes>${info.tuplet[1]}</normal-notes></time-modification>`);
      }
      if (item.tieStop || item.tieStart || info.tuplet) {
        lines.push('        <notations>');
        if (item.tieStop) lines.push('          <tied type="stop"/>');
        if (item.tieStart) lines.push('          <tied type="start"/>');
        if (info.tuplet) lines.push('          <tuplet type="start" bracket="yes"/>');
        lines.push('        </notations>');
      }
      if (!item.rest && item.note.lyric && item.first) {
        lines.push('        <lyric number="1"><syllabic>single</syllabic><text>' + xmlEscape(item.note.lyric) + '</text></lyric>');
      }
      lines.push('      </note>');
    });
    if (mi === measures.length - 1) lines.push('      <barline location="right"><bar-style>light-heavy</bar-style></barline>');
    lines.push('    </measure>');
  });

  lines.push('  </part>');
  lines.push('</score-partwise>');
  return lines.join('\n');
}

/* --------------------------------- JSON --------------------------------- */

export function buildProjectJSON(project) {
  const copy = JSON.parse(JSON.stringify({ ...project, audio: undefined }));
  copy.app = 'hummer-and-summer';
  return JSON.stringify(copy, null, 2);
}

export function parseProjectJSON(text) {
  const data = JSON.parse(text);
  if (!data || !Array.isArray(data.notes)) throw new Error('프로젝트 파일이 아닙니다');
  return data;
}

export function safeFilename(name, fallback = 'hummer-and-summer') {
  const base = String(name || '').trim().replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim();
  return (base || fallback).slice(0, 60);
}
