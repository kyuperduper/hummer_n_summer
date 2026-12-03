/* HumScore — start point & pickup-measure re-flow
 *
 * The analysis of a recording is kept verbatim (`project.raw.events`, absolute
 * seconds from the start of the audio). Everything the score shows is derived
 * from it, so the user can move the starting point — cut the breath before the
 * first sung note, declare a pickup measure, change the BPM — and the whole
 * melody is rebuilt from the same raw notes instead of being re-analysed.
 */
import { buildSequence } from './quantize.js';
import { measureTicks, makeId } from './theory.js';

/** Offset step sizes (ticks) available for the current metre. */
export function startSteps(timeSig = '4/4') {
  const bar = measureTicks(timeSig);
  const beat = beatTicks(timeSig);
  const steps = [-bar / 2, -beat, -beat / 2, 0, beat / 2, beat, bar / 2];
  const out = [];
  for (const s of steps) {
    const v = Math.round(Math.max(-bar / 2, Math.min(bar / 2, s)));
    if (!out.includes(v)) out.push(v);
  }
  return out.sort((a, b) => a - b);
}

export function beatTicks(timeSig = '4/4') {
  const den = Number(String(timeSig).split('/')[1]) || 4;
  return Math.round(192 / den);
}

function halfBarWordsBar(bar, beat) {
  const beats = Math.round(bar / beat);
  return beats === 2 ? '반마디(1박)' : `반마디(${beats / 2}박)`;
}

/** Human name of an offset, e.g. "반마디(2박) 일찍 시작". */
export function offsetLabel(ticks, timeSig = '4/4') {
  const v = Math.round(ticks || 0);
  if (!v) return '정박 시작';
  const bar = measureTicks(timeSig);
  const beat = beatTicks(timeSig);
  const size = Math.abs(v);
  let name;
  if (Math.abs(size - bar / 2) < 0.5) name = halfBarWordsBar(bar, beat);
  else if (Math.abs(size - beat) < 0.5) name = '1박';
  else if (Math.abs(size - beat / 2) < 0.5) name = '반박';
  else if (Math.abs(size - bar) < 0.5) name = '1마디';
  else name = `${Math.round(size / beat * 2) / 2}박`;
  return `${name} ${v > 0 ? '일찍' : '늦게'} 시작`;
}

export function clampOffset(ticks, timeSig = '4/4') {
  const bar = measureTicks(timeSig);
  const v = Math.round(Number(ticks) || 0);
  return Math.max(-Math.floor(bar / 2), Math.min(Math.floor(bar / 2), v));
}

export function hasRaw(project) {
  return !!(project && project.raw && Array.isArray(project.raw.events) && project.raw.events.length);
}

/** Raw note events, re-indexed so `src` always points into `project.raw.events`. */
export function rawEventsFrom(project, cutIndex = 0) {
  if (!hasRaw(project)) return [];
  const events = project.raw.events;
  const cut = Math.max(0, Math.min(events.length - 1, Math.round(cutIndex) || 0));
  return events.slice(cut).map((e, i) => ({ ...e, src: cut + i }));
}

/**
 * Rebuild the melody from the stored raw notes.
 * @param {object} project
 * @param {object} opts
 * @param {number} [opts.offsetTicks] signed start offset (see offsetLabel)
 * @param {number} [opts.cutIndex] index of the raw note that starts the score
 * @param {number} [opts.bpm]
 * @param {string} [opts.timeSig]
 * @param {string} [opts.grid]
 * @param {number} [opts.strength]
 * @param {string[]} [opts.lyrics] lyrics of the current sounding notes, kept by position
 * @returns {{notes:Array, offsetTicks:number, cutIndex:number, pickupTicks:number, leadTicks:number}|null}
 */
export function requantizeNotes(project, {
  offsetTicks = project.startOffset || 0,
  cutIndex = (project.raw && project.raw.cut) || 0,
  bpm = project.bpm,
  timeSig = project.timeSig,
  grid = project.grid,
  strength = project.quantStrength,
  lyrics = null
} = {}) {
  if (!hasRaw(project)) return null;
  const events = rawEventsFrom(project, cutIndex);
  if (!events.length) return null;
  const offset = clampOffset(offsetTicks, timeSig);
  const pickupTicks = offset > 0 ? offset : 0;
  const leadTicks = offset < 0 ? -offset : 0;

  const seq = buildSequence(events, {
    bpm, timeSig, grid, strength,
    padEnd: true,
    pickupTicks,
    leadTicks
  });
  if (!seq.length) return null;

  const baseMidi = project.baseMidi || 60;
  let lyricIdx = 0;
  const notes = [];
  let prev = null;
  seq.forEach((n) => {
    const id = makeId();
    if (n.rest) {
      notes.push({ id, rest: true, dur: n.dur, lyric: '' });
      prev = null;
      return;
    }
    // A tied continuation of the same raw note carries no lyric of its own.
    const continuation = !!(prev && prev.tie && typeof n.src === 'number' && n.src === prev.src);
    const lyric = continuation || !lyrics || lyricIdx >= lyrics.length ? '' : (lyrics[lyricIdx] || '');
    if (!continuation) lyricIdx += 1;
    const note = {
      id,
      rest: false,
      relSemi: n.midi - baseMidi,
      dur: n.dur,
      lyric,
      tie: !!n.tie,
      src: typeof n.src === 'number' ? n.src : undefined
    };
    notes.push(note);
    prev = note;
  });
  return {
    notes,
    offsetTicks: offset,
    cutIndex: events[0].src,
    pickupTicks,
    leadTicks
  };
}

/** Lyrics of the current sounding notes, in order (tied continuations skipped). */
export function currentLyrics(project) {
  const out = [];
  project.notes.forEach((n, i) => {
    if (n.rest) return;
    const prev = project.notes[i - 1];
    if (prev && !prev.rest && prev.tie && prev.relSemi === n.relSemi) return;
    out.push(n.lyric || '');
  });
  return out;
}
