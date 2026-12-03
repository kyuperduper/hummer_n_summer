import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSequence, quantizeEvents, splitAtBarlines, noteStarts, totalTicks, cleanEvents,
  gridTicks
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
