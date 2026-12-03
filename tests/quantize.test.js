import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSequence, quantizeEvents, splitAtBarlines, noteStarts, totalTicks, cleanEvents,
  gridTicks, estimateBpm
} from '../web/js/quantize.js';
import { measureTicks } from '../web/js/theory.js';

function eventsFromBeats(midiSeq, { bpm = 100, beat = 0.6, jitter = 0 } = {}) {
  let t = 0.25;
  const seed = 12345;
  let r = seed;
  const rnd = () => ((r = (r * 16807) % 2147483647) / 2147483647) * 2 - 1;
  return midiSeq.map((midi, i) => {
    const e = { midi, start: t + jitter * rnd(), dur: beat * 0.92 };
    t += beat;
    return e;
  });
}

test('±90ms jitter is snapped onto the quarter grid', () => {
  const events = eventsFromBeats([60, 62, 64, 65, 67, 69, 71, 72], { bpm: 100, beat: 0.6, jitter: 0.09 });
  const seq = buildSequence(events, { bpm: 100, timeSig: '4/4', grid: '1/4', strength: 1 });
  const starts = noteStarts(seq);
  assert.equal(seq.length, 8, 'no extra rests or splits');
  assert.ok(seq.every(n => !n.rest));
  assert.deepEqual(starts, [0, 48, 96, 144, 192, 240, 288, 336]);
  assert.ok(seq.every(n => n.dur === 48));
});

test('jittered eighths at 120bpm snap cleanly with partial strength', () => {
  const events = eventsFromBeats([60, 62, 64, 65, 67, 69, 71, 72], { bpm: 120, beat: 0.25, jitter: 0.035 });
  const seq = buildSequence(events, { bpm: 120, timeSig: '4/4', grid: '1/8', strength: 0.9 });
  assert.ok(seq.every(n => !n.rest));
  assert.deepEqual(noteStarts(seq), [0, 24, 48, 72, 96, 120, 144, 168]);
  assert.equal(totalTicks(seq), 192);

  const soft = buildSequence(events, { bpm: 120, timeSig: '4/4', grid: '1/8', strength: 0.5 });
  assert.ok(soft.every(n => n.dur % 12 === 0));
});

test('short glitches under 65ms are removed', () => {
  const events = [
    { midi: 60, start: 0.0, dur: 0.5 },
    { midi: 72, start: 0.52, dur: 0.03 },  // glitch on another pitch
    { midi: 60, start: 0.56, dur: 0.44 }
  ];
  const cleaned = cleanEvents(events);
  assert.ok(cleaned.every(e => e.midi === 60), 'the 30ms blip on another pitch is gone');
  const seq = buildSequence(events, { bpm: 100, grid: '1/4', strength: 1 });
  assert.ok(seq.filter(n => !n.rest).every(n => n.midi === 60));
  assert.ok(seq.filter(n => !n.rest).length <= 2);
});

test('adjacent equal pitches are merged', () => {
  const events = [
    { midi: 64, start: 0.0, dur: 0.3 },
    { midi: 64, start: 0.32, dur: 0.28 },
    { midi: 67, start: 0.62, dur: 0.3 }
  ];
  const seq = buildSequence(events, { bpm: 100, grid: '1/4', strength: 1 });
  assert.equal(seq.filter(n => !n.rest).length, 2);
});

test('notes crossing a bar line are split with a tie', () => {
  const base = [
    { rest: false, midi: 60, dur: 48 },
    { rest: false, midi: 62, dur: 48 },
    { rest: false, midi: 64, dur: 48 },
    { rest: false, midi: 65, dur: 72 } // starts at 144, crosses bar 192
  ];
  const seq = splitAtBarlines(base, '4/4', { padEnd: false });
  const starts = noteStarts(seq);
  const tied = seq.filter(n => n.tie);
  assert.equal(tied.length, 1);
  assert.equal(starts[starts.length - 2], 144);
  assert.equal(seq[seq.length - 2].dur, 48);
  assert.equal(seq[seq.length - 1].dur, 24);
  assert.equal(starts[starts.length - 1], 192);
  assert.equal(totalTicks(seq), 216);
});

test('bar padding completes the final measure with rests', () => {
  const seq = splitAtBarlines([{ rest: false, midi: 60, dur: 48 }], '4/4', { padEnd: true });
  assert.equal(totalTicks(seq), 192);
  assert.ok(seq.filter(n => n.rest).length >= 1);
});

test('three-four and six-eight grids have correct lengths', () => {
  const seq3 = buildSequence(
    eventsFromBeats([60, 62, 64], { bpm: 90, beat: 60 / 90 }),
    { bpm: 90, timeSig: '3/4', grid: '1/4', strength: 1 }
  );
  assert.equal(totalTicks(seq3), 144);
  const seq6 = buildSequence(
    eventsFromBeats([60, 62, 64, 65, 67, 69], { bpm: 120, beat: 60 / 120 / 2 }),
    { bpm: 120, timeSig: '6/8', grid: '1/8', strength: 1, padEnd: true }
  );
  assert.equal(totalTicks(seq6), 144);
});

test('grid ticks', () => {
  assert.deepEqual([gridTicks('1/4'), gridTicks('1/8'), gridTicks('1/16')], [48, 24, 12]);
});

/* ------------------------------ tempo estimate ------------------------------ */

/** A hummed line: note lengths in beats at `bpm`, with human-scale timing jitter. */
function tempoEvents(units, { bpm = 96, jitter = 0, seed = 7, restAfter = -1, restSec = 0 } = {}) {
  let r = seed;
  const rnd = () => ((r = (r * 16807) % 2147483647) / 2147483647) * 2 - 1;
  const beat = 60 / bpm;
  let t = 0.4;
  return units.map((u, i) => {
    const e = {
      midi: 60 + (i % 5),
      start: +(t + jitter * rnd()).toFixed(4),
      dur: +(beat * u * 0.92 + jitter * rnd()).toFixed(4)
    };
    t += beat * u;
    if (i === restAfter) t += restSec;
    return e;
  });
}

test('estimateBpm restores a quarter-note hum to the tempo it was sung at', () => {
  for (const bpm of [72, 84, 96, 108]) {
    const events = tempoEvents(new Array(8).fill(1), { bpm, jitter: 0.03 });
    const est = estimateBpm(events);
    assert.ok(Math.abs(est - bpm) <= 2, `${bpm} BPM hum estimated as ${est}`);
  }
});

test('estimateBpm restores an eighth-note hum and a mixed eighth/quarter line', () => {
  const eighth = tempoEvents([0.5, 0.5, 0.5, 0.5, 1, 0.5, 0.5, 1], { bpm: 84, jitter: 0.03 });
  assert.ok(Math.abs(estimateBpm(eighth) - 84) <= 2, `eighths @84: ${estimateBpm(eighth)}`);
  const mixed = tempoEvents([1, 0.5, 0.5, 2, 1, 0.5, 0.5, 2], { bpm: 108, jitter: 0.03 });
  const est = estimateBpm(mixed);
  assert.ok(Math.abs(est - 108) <= 2, `mixed @108: ${est}`);
});

test('estimateBpm ignores the long rest between two phrases', () => {
  const sung = tempoEvents([1, 1, 1, 1, 1, 1, 1, 1], { bpm: 100, jitter: 0.03, restAfter: 3, restSec: 3.5 });
  const est = estimateBpm(sung);
  assert.ok(Math.abs(est - 100) <= 2, `phrases @100: ${est}`);
});

test('estimateBpm keeps the answer inside the search range', () => {
  const defaultLo = 64;
  const defaultHi = 136;
  const fast = tempoEvents(new Array(10).fill(1), { bpm: 240 });
  const slow = tempoEvents(new Array(6).fill(1), { bpm: 40 });
  for (const [label, events] of [['fast', fast], ['slow', slow]]) {
    const est = estimateBpm(events);
    assert.ok(est >= defaultLo && est <= defaultHi, `${label}: ${est} outside ${defaultLo}-${defaultHi}`);
  }
  const narrow = estimateBpm(tempoEvents(new Array(8).fill(1), { bpm: 96 }), { minBpm: 80, maxBpm: 100 });
  assert.ok(narrow >= 80 && narrow <= 100, `narrow range: ${narrow}`);
  const high = estimateBpm(tempoEvents(new Array(8).fill(1), { bpm: 120 }), { minBpm: 120, maxBpm: 140 });
  assert.ok(high >= 120 && high <= 140, `high range: ${high}`);
});

test('estimateBpm returns null when there is not enough to measure', () => {
  assert.equal(estimateBpm([]), null);
  assert.equal(estimateBpm(undefined), null);
  assert.equal(estimateBpm([{ start: 0, dur: 0.5 }, { start: 0.6, dur: 0.5 }]), null, 'two notes');
  // Three notes but the only gap is a phrase rest: no interval inside a phrase.
  assert.equal(estimateBpm([
    { start: 0.0, dur: 0.5 }, { start: 0.55, dur: 0.5 }, { start: 6.0, dur: 0.5 }
  ]), null, 'phrase rest only');
});

test('estimateBpm lines the tune up with eighths and quarters, not sixteenths', () => {
  for (const [bpm, units] of [
    [96, [1, 1, 1, 1, 1, 1, 1, 1]],
    [84, [0.5, 0.5, 0.5, 0.5, 1, 0.5, 0.5, 1]],
    [108, [1, 0.5, 0.5, 2, 1, 0.5, 0.5, 2]]
  ]) {
    const events = tempoEvents(units, { bpm, jitter: 0.03 });
    const est = estimateBpm(events);
    const seq = buildSequence(events, { bpm: est, timeSig: '4/4', grid: '1/8', strength: 1, padEnd: true });
    const notes = seq.filter((n) => !n.rest);
    assert.equal(notes.length, units.length, `${bpm}: note count at ${est}`);
    for (const n of notes) {
      assert.equal(n.dur % 24, 0, `${bpm}: ${n.dur} ticks is not an eighth at ${est}`);
    }
  }
});
