/* HumScore — rhythm quantisation and sequence assembly
 * Turns detected note events (seconds) into a clean, bar-aligned note sequence
 * in musical ticks (1 quarter = 48), with glitch removal, merging, rests and
 * ties across bar lines.
 */
import {
  TICKS_QUARTER, RESTS, measureTicks, nearestDuration, largestValueAtMost, splitDuration
} from './theory.js';

export const GRID_TICKS = { '1/4': 48, '1/8': 24, '1/16': 12, '1/32': 6 };
export const GRID_LABELS = { '1/4': '4분', '1/8': '8분', '1/16': '16분', '1/32': '32분' };

export function secondsToTicks(sec, bpm) {
  return sec * (bpm / 60) * TICKS_QUARTER;
}

export function ticksToSeconds(ticks, bpm) {
  return ticks / TICKS_QUARTER * (60 / bpm);
}

export function gridTicks(grid) {
  return GRID_TICKS[grid] || GRID_TICKS['1/16'];
}

/**
 * Clean raw detected segments: drop too-short blips, merge same-pitch
 * neighbours separated by a tiny gap.
 */
export function cleanEvents(events, { minDur = 0.065, mergeGap = 0.02 } = {}) {
  const src = (events || [])
    .filter(e => e && isFinite(e.start) && isFinite(e.dur) && isFinite(e.midi) && e.dur > 0)
    .slice()
    .sort((a, b) => a.start - b.start);

  const merged = [];
  for (const e of src) {
    const last = merged[merged.length - 1];
    if (last && Math.abs(last.midi - e.midi) < 0.6 && e.start - (last.start + last.dur) < mergeGap) {
      last.dur = Math.max(last.dur, e.start + e.dur - last.start);
      last.confidence = Math.max(last.confidence || 0, e.confidence || 0);
      continue;
    }
    merged.push({ ...e });
  }

  const out = [];
  for (let i = 0; i < merged.length; i++) {
    const e = merged[i];
    if (e.dur >= minDur) { out.push(e); continue; }
    const prev = out[out.length - 1];
    const next = merged[i + 1];
    if (prev && Math.abs(prev.midi - e.midi) < 0.6) {
      prev.dur = Math.max(prev.dur, e.start + e.dur - prev.start);
    } else if (next && Math.abs(next.midi - e.midi) < 0.6) {
      next.start = Math.min(next.start, e.start);
      next.dur = Math.max(next.dur, next.start + next.dur - e.start);
    }
  }
  // Absorb short pitch slides (80–120 ms wobbles at note boundaries) into the
  // neighbouring note they slide from or to.
  const absorbed = [];
  for (let i = 0; i < out.length; i++) {
    const e = out[i];
    const prev = absorbed[absorbed.length - 1];
    const next = out[i + 1];
    if (e.dur < 0.12 && prev && Math.abs(prev.midi - e.midi) <= 1.2 && Math.abs((next ? next.midi : e.midi) - e.midi) <= 1.6) {
      prev.dur = Math.max(prev.dur, e.start + e.dur - prev.start);
      continue;
    }
    if (e.dur < 0.12 && next && Math.abs(next.midi - e.midi) <= 1.2) {
      next.start = e.start;
      next.dur = e.start + e.dur + next.dur - e.start;
      continue;
    }
    if (e.dur < minDur) continue;
    absorbed.push(e);
  }
  out.length = 0;
  out.push(...absorbed);

  // Merge same-pitch neighbours that became adjacent after blip removal.
  const mergedAgain = [];
  for (const e of out) {
    const last = mergedAgain[mergedAgain.length - 1];
    if (last && Math.abs(last.midi - e.midi) < 0.6 && e.start - (last.start + last.dur) <= mergeGap + 1e-6) {
      last.dur = Math.max(last.dur, e.start + e.dur - last.start);
      continue;
    }
    mergedAgain.push(e);
  }
  return mergedAgain;
}

/** Split a tick length into standard, printable values that sum exactly. */
export function exactValues(total, list = RESTS) {
  let left = Math.max(0, Math.round(total));
  const out = [];
  let guard = 0;
  while (left > 0 && guard++ < 64) {
    const v = largestValueAtMost(left, list);
    if (!v || v.ticks <= 0) break;
    out.push(v);
    left -= v.ticks;
  }
  if (left > 0 && out.length) out[out.length - 1] = { ...out[out.length - 1], ticks: out[out.length - 1].ticks + left };
  return out;
}

/**
 * Quantise events onto a rhythmic grid.
 * @returns {Array<{midi,dur,rest:false,tie?:boolean}>} durations in ticks
 */
export function quantizeEvents(events, {
  bpm = 96, timeSig = '4/4', grid = '1/16', strength = 0.85, minDur = 0.065,
  mergeGap = 0.02
} = {}) {
  const baseGrid = gridTicks(grid);
  // Strength picks how fine the correction grid is: 100% → the chosen note
  // value, 50% → half of it, below → a quarter (never finer than 1/32 triplet).
  const g = Math.max(6, Math.round(baseGrid * (strength >= 0.8 ? 1 : strength >= 0.5 ? 0.5 : 0.25)));
  const cleaned = cleanEvents(events, { minDur, mergeGap });
  if (!cleaned.length) return [];

  const raw = cleaned.map(e => ({
    midi: e.midi,
    src: e.src,
    startTicks: secondsToTicks(e.start, bpm),
    endTicks: secondsToTicks(e.start + e.dur, bpm)
  }));
  // Normalise so the melody starts on beat one.
  const shift = raw[0].startTicks;

  const snapped = [];
  let prev = -Infinity;
  for (const r of raw) {
    const rel = r.startTicks - shift;
    const target = Math.round(rel / g) * g;
    const mixed = rel + (target - rel) * Math.min(1, strength);
    let on = Math.round(mixed / g) * g;
    if (on <= prev) on = prev + Math.max(1, Math.round(g * Math.max(0.25, strength)));
    prev = on;
    snapped.push(on);
  }

  const seq = [];
  let pos = 0;
  for (let i = 0; i < raw.length; i++) {
    const on = Math.max(snapped[i], pos);
    if (on > pos) {
      for (const piece of splitDuration(on - pos, RESTS)) {
        seq.push({ rest: true, dur: piece.ticks });
      }
      pos = on;
    }
    const rawDur = raw[i].endTicks - raw[i].startTicks;
    const lastEndRaw = raw[i].endTicks - shift;
    const endTarget = Math.round(lastEndRaw / g) * g;
    const endQ = Math.max(on + g, Math.round((lastEndRaw + (endTarget - lastEndRaw) * Math.min(1, strength)) / g) * g);
    let slot = i + 1 < snapped.length ? snapped[i + 1] - on : Math.max(g, endQ - on);
    slot = Math.max(g, Math.round(slot / g) * g);

    let dur;
    const gapTicks = slot - rawDur;
    const detachThreshold = Math.max(g * 1.5, secondsToTicks(0.12, bpm));
    if (gapTicks > detachThreshold) {
      // clearly detached: keep a shorter note and leave the rest of the slot silent
      dur = Math.min(slot - g, Math.max(g, Math.round(rawDur / g) * g));
    } else {
      dur = slot; // legato singing reaches the next onset
    }
    dur = Math.max(g, Math.round(dur / g) * g);

    // Printable note values; long or unusual lengths become tied notes.
    const parts = exactValues(dur, RESTS);
    parts.forEach((p, idx) => {
      seq.push({
        rest: false,
        midi: Math.round(raw[i].midi),
        dur: p.ticks,
        tie: idx < parts.length - 1,
        src: raw[i].src
      });
    });
    pos = on + dur;
  }
  return seq;
}

/**
 * Split notes and rests that cross bar lines, adding ties.
 * The input is a flat sequential list (no absolute starts); positions are
 * recomputed here. `pickupTicks` shortens the first measure (못갖춘마디), so the
 * bar lines after it fall where the downbeat is.
 */
export function splitAtBarlines(notes, timeSig = '4/4', { padEnd = true, pickupTicks = 0 } = {}) {
  const bar = measureTicks(timeSig);
  const pickup = pickupTicks > 0 && pickupTicks < bar ? Math.round(pickupTicks) : 0;
  const out = [];
  let pos = 0;
  let boundary = pickup > 0 ? pickup : bar;
  for (const n of notes) {
    let left = Math.max(1, Math.round(n.dur));
    let current = { ...n };
    while (left > 0) {
      if (pos >= boundary) boundary += bar;
      const take = Math.min(left, boundary - pos);
      current.dur = take;
      if (take < left && !current.rest) current.tie = true;
      out.push(current);
      pos += take;
      left -= take;
      if (left > 0) {
        current = { ...n, tie: false };
        if (n.rest) current.rest = true;
      }
    }
  }
  if (padEnd) {
    while (pos > boundary) boundary += bar;
    const missing = boundary - pos;
    if (missing > 0) {
      for (const piece of exactValues(missing, RESTS)) {
        out.push({ rest: true, dur: piece.ticks });
      }
    }
  }
  return out;
}

export function noteStarts(notes) {
  let pos = 0;
  return notes.map(n => {
    const s = pos;
    pos += n.dur;
    return s;
  });
}

export function totalTicks(notes) {
  return notes.reduce((a, n) => a + n.dur, 0);
}

/** Build a musical note sequence from raw events. */
export function buildSequence(events, opts = {}) {
  const quantized = quantizeEvents(events, opts);
  const lead = Math.max(0, Math.round(opts.leadTicks || 0));
  const pickupTicks = Math.max(0, Math.round(opts.pickupTicks || 0));
  let list = quantized;
  if (lead > 0 && quantized.length) {
    const rests = exactValues(lead, RESTS).map(p => ({ rest: true, dur: p.ticks }));
    list = [...rests, ...quantized];
  }
  const withId = list.map((n, i) => ({ ...n, id: 'n' + (i + 1) }));
  const splitted = splitAtBarlines(withId, opts.timeSig || '4/4', {
    padEnd: opts.padEnd !== false,
    pickupTicks
  });
  return splitted.map((n, i) => ({ ...n, id: 'n' + (i + 1), lyric: n.lyric || '' }));
}
