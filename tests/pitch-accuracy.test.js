import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeHum, synthHumWav, bandLimit, pitchTrack, segmentTrack, hzToMidi, midiToHz,
  estimateTuningCents, correctOctaves, SUBOCTAVE_RATIO, rmsOf
} from '../web/js/pitch.js';

const SR = 44100;

const MELODY = [
  { midi: 60, beats: 1 }, { midi: 62, beats: 1 }, { midi: 64, beats: 1 },
  { midi: 65, beats: 2 }, { midi: 64, beats: 1 }, { midi: 62, beats: 1 },
  { midi: 60, beats: 2 }
];
const EXPECTED = MELODY.map(n => n.midi);

function analyse(melody, synthOpts = {}, analyzeOpts = {}) {
  const { samples, sampleRate } = synthHumWav(melody, { bpm: 100, ...synthOpts });
  return analyzeHum({ samples, sampleRate }, { minDur: 0.06, ...analyzeOpts });
}

function noise(n, amp, seed = 3) {
  let r = seed;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    r = (r * 16807) % 2147483647;
    out[i] = ((r / 2147483647) * 2 - 1) * amp;
  }
  return out;
}

test('the hum band-limit removes sub-70Hz rumble without touching the voice band', () => {
  const n = SR;
  const rumble = new Float32Array(n);
  const voice = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    rumble[i] = 0.55 * Math.sin(2 * Math.PI * 38 * i / SR);
    voice[i] = 0.2 * Math.sin(2 * Math.PI * 220 * i / SR);
  }
  const mixed = new Float32Array(n);
  for (let i = 0; i < n; i++) mixed[i] = rumble[i] + voice[i];

  const limited = bandLimit(mixed, SR);
  const rumbleOnly = bandLimit(rumble, SR);
  const voiceOnly = bandLimit(voice, SR);

  assert.ok(rmsOf(limited) < rmsOf(mixed) * 0.45,
    `rumble is attenuated (${rmsOf(mixed).toFixed(3)} -> ${rmsOf(limited).toFixed(3)})`);
  assert.ok(rmsOf(rumbleOnly) < rmsOf(rumble) * 0.2, 'a pure 38Hz rumble is mostly gone');
  assert.ok(rmsOf(voiceOnly) > rmsOf(voice) * 0.85, 'a 220Hz hum keeps its level');
});

test('a rumble-heavy recording still hums at the right pitch', () => {
  const { samples, sampleRate } = synthHumWav(MELODY, { bpm: 100 });
  const polluted = new Float32Array(samples.length + SR / 2);
  for (let i = 0; i < polluted.length; i++) {
    polluted[i] = i < samples.length ? samples[i] : 0;
    polluted[i] += 0.7 * Math.sin(2 * Math.PI * 35 * i / sampleRate);
  }
  const res = analyzeHum({ samples: polluted, sampleRate }, { minDur: 0.06 });
  assert.deepEqual(res.notes.map(n => n.midi), EXPECTED);
});

test('a strong 2nd harmonic (YIN reads an octave high) is folded back to the sung octave', () => {
  // Fundamental much weaker than its octave: YIN locks onto the harmonic.
  const res = analyse(MELODY, { partials: [0.18, 0.85, 0.12, 0.05] });
  assert.deepEqual(res.notes.map(n => n.midi), EXPECTED);
  assert.ok(res.octaveFixes > 20, `octave stage corrected ${res.octaveFixes} frames`);
});

test('a mid-melody register flip is brought back onto the melody line', () => {
  const first = [{ midi: 60, beats: 1 }, { midi: 62, beats: 1 }, { midi: 64, beats: 1 }, { midi: 65, beats: 2 }];
  const second = [{ midi: 64, beats: 1 }, { midi: 62, beats: 1 }, { midi: 60, beats: 2 }];
  const a = synthHumWav(first, { bpm: 100 });
  const b = synthHumWav(second, { bpm: 100, partials: [0.18, 0.85, 0.12, 0.05], seed: 11 });
  const samples = new Float32Array(a.samples.length + b.samples.length);
  samples.set(a.samples, 0);
  samples.set(b.samples, a.samples.length);
  const res = analyzeHum({ samples, sampleRate: SR }, { minDur: 0.06 });
  assert.deepEqual(res.notes.map(n => n.midi), [...first, ...second].map(n => n.midi));
});

test('the sub-octave ratio tells a weak fundamental apart from a missing one', () => {
  const withFundamental = synthHumWav([{ midi: 60, beats: 3 }], { partials: [0.18, 0.85, 0.12, 0.05], vibrato: 0 });
  const track = pitchTrack({ samples: withFundamental.samples, sampleRate: SR }, { band: false, octaveFix: false });
  const voiced = track.frames.filter(f => f.voiced);
  const evidence = voiced.map(f => f.subOctave).sort((x, y) => x - y);
  const medianEvidence = evidence[evidence.length >> 1];
  assert.ok(medianEvidence > SUBOCTAVE_RATIO, `evidence ${medianEvidence.toFixed(3)}`);

  const pureSecond = synthHumWav([{ midi: 60, beats: 3 }], { partials: [0.0, 0.85, 0.12, 0.05], vibrato: 0 });
  const track2 = pitchTrack({ samples: pureSecond.samples, sampleRate: SR }, { band: false, octaveFix: false });
  const voiced2 = track2.frames.filter(f => f.voiced);
  const evidence2 = voiced2.map(f => f.subOctave).sort((x, y) => x - y);
  const median2 = evidence2[evidence2.length >> 1];
  assert.ok(median2 < SUBOCTAVE_RATIO, `no-fundamental evidence ${median2.toFixed(3)}`);
});

test('a hum sung 28 cents flat is still read at the written semitones', () => {
  const res = analyse(MELODY, { detuneCents: -28 });
  assert.deepEqual(res.notes.map(n => n.midi), EXPECTED);
  assert.ok(Math.abs(res.tuningCents + 28) < 8, `tuning ${res.tuningCents} cents`);
});

test('a hum sung 45 cents flat is compensated before rounding', () => {
  const res = analyse(MELODY, { detuneCents: -45 });
  assert.deepEqual(res.notes.map(n => n.midi), EXPECTED);
  assert.ok(Math.abs(res.tuningCents + 45) < 8, `tuning ${res.tuningCents} cents`);
});

test('an in-tune hum reports no tuning correction', () => {
  const res = analyse(MELODY);
  assert.ok(Math.abs(res.tuningCents) < 12, `tuning ${res.tuningCents} cents`);
});

test('each note takes the stable middle of the note, not the attack glide', () => {
  // 0.9 s note: a 2-semitone portamento over the first 0.2 s, then steady.
  const frames = [];
  const steps = 90;
  for (let i = 0; i < steps; i++) {
    const t = i * 0.01;
    const glide = Math.min(1, i / 20);
    const midi = 62 + 2 * glide;
    frames.push({ t, midi, clarity: 0.92, rms: 0.08, freq: midiToHz(midi), voiced: true });
  }
  const segs = segmentTrack(frames, { minDur: 0.2 });
  assert.equal(segs.length, 1);
  assert.equal(segs[0].midi, 64);
  assert.ok(Math.abs(segs[0].cents) <= 8, `cents ${segs[0].cents}`);
});

test('a quiet note at the very end is still trimmed by time, not by frame count', () => {
  const frames = [];
  for (let i = 0; i < 60; i++) {
    const t = i * 0.01;
    const midi = i < 12 ? 60 + 1.5 : (i > 52 ? 60 + 1.2 : 60);
    frames.push({ t, midi, clarity: i > 52 ? 0.55 : 0.9, rms: i > 52 ? 0.02 : 0.08, freq: midiToHz(midi), voiced: true });
  }
  const segs = segmentTrack(frames, { minDur: 0.2 });
  assert.equal(segs[0].midi, 60);
});

test('octave path correction keeps a genuine octave leap', () => {
  const frames = [];
  let t = 0;
  const push = (midi, n, clarity = 0.9) => {
    for (let i = 0; i < n; i++) {
      frames.push({ t, midi, clarity, rms: 0.08, freq: midiToHz(midi), voiced: true, subOctave: 0 });
      t += 0.01;
    }
  };
  push(60, 40);
  push(72, 40);
  push(60, 40);
  const before = frames.map(f => f.midi);
  const { fixes } = correctOctaves(frames);
  assert.deepEqual(frames.map(f => f.midi), before);
  assert.equal(fixes, 0);
});

test('octave path correction folds a sustained harmonic jump', () => {
  const frames = [];
  let t = 0;
  const push = (midi, n, sub = 0) => {
    for (let i = 0; i < n; i++) {
      frames.push({ t, midi, clarity: 0.9, rms: 0.08, freq: midiToHz(midi), voiced: true, subOctave: sub });
      t += 0.01;
    }
  };
  push(60, 30, 0);
  push(72, 30, 0.3); // reads an octave high, but carries its real fundamental
  push(60, 30, 0);
  correctOctaves(frames);
  assert.deepEqual([...new Set(frames.map(f => f.midi))], [60]);
});

test('tuning estimate is a circular mean, not a wrapped average', () => {
  const frames = [];
  for (let i = 0; i < 40; i++) {
    const cents = i % 2 ? -48 : 48; // both sides of the ±50 wrap
    const midi = 60 + cents / 100;
    frames.push({ t: i * 0.01, midi, clarity: 0.9, rms: 0.08, freq: midiToHz(midi), voiced: true });
  }
  const cents = estimateTuningCents(frames);
  assert.ok(Math.abs(Math.abs(cents) - 50) < 1, `circular mean ${cents}`);
});

test('vibrato and breath noise do not split a note into octaves', () => {
  const res = analyse(MELODY, { vibrato: 0.9, breath: 0.06 });
  assert.deepEqual(res.notes.map(n => n.midi), EXPECTED);
});
