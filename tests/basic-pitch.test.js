import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { synthHumWav, analyzeHum } from '../web/js/pitch.js';
import {
  notesFromBasicPitch, decodeBasicPitch, contourPitch, bpFrameTime, prepareAudio,
  analyzeHumAI, BP_SAMPLE_RATE, BP_FRAME_SECONDS
} from '../web/js/basic-pitch-engine.js';
import { transcribe, readWav } from './basic-pitch-node.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const VENDOR = path.join(ROOT, 'web', 'vendor', 'basic-pitch');

const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b} (tol ${tol})`);

async function analyse(melody, synthOpts = {}, engineOpts = {}) {
  const { samples, sampleRate } = synthHumWav(melody, { bpm: 100, vibrato: 0.3, seed: 5, ...synthOpts });
  const result = await notesFromBasicPitch({ samples, sampleRate }, transcribe, { minDur: 0.075, ...engineOpts });
  return { result, bpm: synthOpts.bpm || 100 };
}

/* --------------------------------- static --------------------------------- */

test('the AI runtime and weights are bundled locally, not fetched from a CDN', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(VENDOR, 'manifest.json'), 'utf8'));
  assert.equal(manifest.engine, 'spotify-basic-pitch');
  assert.equal(manifest.sampleRate, 22050);
  assert.ok(manifest.files.length >= 3, 'bundle + model.json + weight shard');
  for (const file of manifest.files) {
    const full = path.join(VENDOR, file.path.replace('./vendor/basic-pitch/', ''));
    const buf = fs.readFileSync(full);
    assert.equal(buf.length, file.bytes, `${file.path} size`);
    assert.equal(crypto.createHash('sha256').update(buf).digest('hex'), file.sha256, `${file.path} sha256`);
  }
  const model = JSON.parse(fs.readFileSync(path.join(VENDOR, 'model', 'model.json'), 'utf8'));
  const shards = model.weightsManifest.flatMap((g) => g.paths);
  for (const shard of shards) {
    assert.ok(fs.existsSync(path.join(VENDOR, 'model', shard)), `${shard} shipped`);
    assert.ok(!/^https?:/i.test(shard), 'weights are relative paths');
  }
  const bundle = fs.readFileSync(path.join(VENDOR, 'basic-pitch.bundle.js'), 'utf8');
  assert.ok(!/https?:\/\/(cdn|unpkg|jsdelivr|storage\.googleapis)/i.test(bundle), 'bundle has no CDN URL');
});

test('the app, engine and service worker only reference the local vendor path', () => {
  const engine = fs.readFileSync(path.join(ROOT, 'web', 'js', 'basic-pitch-engine.js'), 'utf8');
  assert.match(engine, /\.\.\/vendor\/basic-pitch\/basic-pitch\.bundle\.js/);
  assert.match(engine, /\.\.\/vendor\/basic-pitch\/model\/model\.json/);
  const sw = fs.readFileSync(path.join(ROOT, 'web', 'sw.js'), 'utf8');
  assert.match(sw, /hummer-summer-v8/);
  for (const asset of ['basic-pitch.bundle.js', 'model/model.json', 'model/group1-shard1of1.bin']) {
    assert.ok(sw.includes(`./vendor/basic-pitch/${asset}`), `${asset} precached`);
  }
  const app = fs.readFileSync(path.join(ROOT, 'web', 'js', 'app.js'), 'utf8');
  assert.match(app, /analyzeHumAI/);
  assert.match(app, /AI 모델 로딩 중/);
  assert.match(app, /음정·박자 분석 중/);
});

/* ------------------------------ pure decode ------------------------------ */

test('model frame time follows the library timeline across the 2 second windows', () => {
  near(bpFrameTime(0), 0, 0.012, 'first frame at t=0');
  // Basic Pitch trims ~10 ms at the head of every 2 s window; the library's own
  // mapping steps back by that amount at a seam and never by more than a frame.
  const before = bpFrameTime(171);
  const after = bpFrameTime(172);
  const step = after - before;
  assert.ok(step > 0 && step < 0.004, `seam step ${step}`);
  near(bpFrameTime(173) - bpFrameTime(172), BP_FRAME_SECONDS, 1e-6, 'grid resumes after the seam');
});

test('contour peaks are read to cents on the 1/3-semitone grid', () => {
  // A contour row whose peak sits exactly on the bin of MIDI 60 is 0 cents.
  const row = new Array(264).fill(0.1);
  const base = (60 - 21) * 3 + 1;
  row[base - 1] = 0.12; row[base] = 0.5; row[base + 1] = 0.12;
  near(contourPitch(row, 60).cents, 0, 2, 'in tune');
  // One bin up = +33.3 cents.
  const up = new Array(264).fill(0.1);
  up[base] = 0.12; up[base + 1] = 0.5; up[base + 2] = 0.12;
  near(contourPitch(up, 60).cents, 100 / 3, 3, 'a third of a semitone sharp');
  const down = new Array(264).fill(0.1);
  down[base - 2] = 0.12; down[base - 1] = 0.5; down[base] = 0.12;
  near(contourPitch(down, 60).cents, -100 / 3, 3, 'a third of a semitone flat');
});

/* ---------------------- continuous track regression ---------------------- */

/** One model frame: a strong bin for `midi`, everything else at the floor. */
function frameAt(midi, amp = 0.8) {
  const row = new Array(88).fill(0.11);
  if (midi >= 21 && midi <= 108) row[midi - 21] = amp;
  return row;
}

/** A contour row whose peak sits at `midi` (1/3-semitone grid, bin offset 1). */
function contourAt(midi, peak = 0.5) {
  const row = new Array(264).fill(0.1);
  const base = Math.round((midi - 21) * 3) + 1;
  row[base - 1] = 0.12;
  row[base] = peak;
  row[base + 1] = 0.12;
  return row;
}

function track(frames) {
  const onsets = frames.map(() => new Array(88).fill(0.11));
  return { frames, onsets, contours: frames.map((row) => {
    let best = 0;
    for (let j = 0; j < 88; j++) if ((row[j] || 0) > (row[best] || 0)) best = j;
    return contourAt(best + 21);
  }) };
}

test('a note hummed between two semitones is one note, not a B2-C3 flicker', () => {
  // 90 frames alternating the two bins either side of the sung pitch: the old
  // per-frame decoder turned this into B2-C3-B2-C3.
  const frames = [];
  for (let i = 0; i < 90; i++) frames.push(frameAt(i % 2 ? 48 : 47));
  const decoded = decodeBasicPitch(track(frames), { minDur: 0.075 });
  assert.equal(decoded.notes.length, 1, `one note, got ${decoded.notes.length}`);
  assert.ok(Math.abs(decoded.notes[0].midiFloat - 47.5) <= 0.6, `midi ${decoded.notes[0].midiFloat}`);
});

test('a brief C#5 harmonic spike inside a B2 note is repaired, not scored', () => {
  const frames = [];
  for (let i = 0; i < 60; i++) frames.push(frameAt(46));
  for (let i = 0; i < 5; i++) frames.push(frameAt(73));
  for (let i = 0; i < 50; i++) frames.push(frameAt(46));
  const decoded = decodeBasicPitch(track(frames), { minDur: 0.075 });
  const midis = decoded.notes.map((n) => Math.round(n.midiFloat));
  assert.deepEqual(midis, [46], `one B2 note, got ${midis}`);
  assert.equal(decoded.octaveFixes, 5, 'the five harmonic frames were repaired');
});

test('global tuning is estimated on the continuous track and removed from the notes', () => {
  // 80 frames of a pitch 30 cents flat of C3 (MIDI 48).
  const frames = [];
  for (let i = 0; i < 80; i++) frames.push(frameAt(48));
  const output = track(frames);
  for (const row of output.contours) {
    const base = Math.round((48 - 21) * 3) + 1; // bin of MIDI 48
    row.fill(0.1);
    row[base - 2] = 0.12;
    row[base - 1] = 0.5;  // peak one 1/3-semitone bin flat of 48
    row[base] = 0.14;
  }
  const decoded = decodeBasicPitch(output, { minDur: 0.075 });
  assert.ok(decoded.tuningCents < -8 && decoded.tuningCents > -45, `tuning ${decoded.tuningCents}`);
  assert.equal(decoded.notes.length, 1);
  const rounded = Math.round(decoded.notes[0].midiFloat);
  assert.equal(rounded, 48, `rounded ${rounded} from ${decoded.notes[0].midiFloat}`);
});

test('a real semitone change still starts a new note', () => {
  const frames = [];
  for (let i = 0; i < 40; i++) frames.push(frameAt(47));
  for (let i = 0; i < 40; i++) frames.push(frameAt(50));
  const decoded = decodeBasicPitch(track(frames), { minDur: 0.075 });
  assert.deepEqual(decoded.notes.map((n) => Math.round(n.midiFloat)), [47, 50]);
});

test('F3 → G3 stays two notes: the F#3 slide between them is not scored', () => {
  // Humming from F3 up to G3 the voice passes through F#3, and the model hears
  // it for a moment. That in-between note is the slide, not a note to print:
  // it must not become F3 → F#3 → G3.
  const frames = [];
  for (let i = 0; i < 40; i++) frames.push(frameAt(53));  // F3
  for (let i = 0; i < 16; i++) frames.push(frameAt(54));  // the slide (~0.19 s)
  for (let i = 0; i < 40; i++) frames.push(frameAt(55));  // G3
  const decoded = decodeBasicPitch(track(frames), { minDur: 0.075 });
  assert.deepEqual(decoded.notes.map((n) => Math.round(n.midiFloat)), [53, 55],
    `got ${decoded.notes.map((n) => Math.round(n.midiFloat))}`);
  // The two notes share the slide's time: no gap opens where the F#3 was.
  const [f, g] = decoded.notes;
  assert.ok(Math.abs(g.start - (f.start + f.dur)) <= 0.012, `gap ${g.start - (f.start + f.dur)}`);
  // Without the slide absorption the decoder does print the middle note.
  const raw = decodeBasicPitch(track(frames), { minDur: 0.075, glideMax: 0 });
  assert.deepEqual(raw.notes.map((n) => Math.round(n.midiFloat)), [53, 54, 55],
    'the slide is a real decode elsewhere — this test guards the absorption');
});

test('the decoder keeps one melody line through harmonic ghosts', () => {
  // Frames: 60 sounds with a strong octave-above ghost, then a true 67.
  const frames = [];
  const onsets = [];
  const contours = [];
  const push = (midi, ghost, n, onset = false) => {
    for (let k = 0; k < n; k++) {
      const row = new Array(88).fill(0.11);
      row[midi - 21] = 0.8;
      row[ghost - 21] = 0.42;
      frames.push(row);
      const on = new Array(88).fill(0.11);
      if (onset && k === 0) on[midi - 21] = 0.9;
      onsets.push(on);
      const c = new Array(264).fill(0.1);
      c[(midi - 21) * 3 + 1] = 0.5;
      c[(ghost - 21) * 3 + 1] = 0.2;
      contours.push(c);
    }
  };
  push(60, 72, 40, true);
  push(67, 79, 40, true);
  const decoded = decodeBasicPitch({ frames, onsets, contours }, { minDur: 0.05 });
  assert.deepEqual(decoded.notes.map((n) => Math.round(n.midiFloat)), [60, 67]);
});

/* --------------------------- real model inference --------------------------- */

test('real model: a C-D-E-F-G hum transcribes the right semitones on the beat', async () => {
  const melody = [60, 62, 64, 65, 67].map((midi) => ({ midi, beats: 1 }));
  const { result } = await analyse(melody);
  assert.deepEqual(result.notes.map((n) => n.midi), melody.map((n) => n.midi));
  assert.equal(result.engine, 'basic-pitch');
  const spb = 0.6;
  melody.forEach((_, i) => {
    const expected = 0.5 + i; // 0.3 s lead-in at 100 BPM
    near(result.notes[i].start / spb, expected, 0.12, `note ${i} onset`);
    near(result.notes[i].dur / spb, 1, 0.16, `note ${i} duration`);
  });
  assert.ok(Math.abs(result.tuningCents) < 8, `in tune: ${result.tuningCents}`);
});

test('real model: repeated notes ("따-따-따") stay separate notes', async () => {
  const melody = [67, 67, 67, 64, 62].map((midi) => ({ midi, beats: 1 }));
  const { result } = await analyse(melody);
  assert.deepEqual(result.notes.map((n) => n.midi), [67, 67, 67, 64, 62]);
  for (let i = 1; i < 3; i++) {
    assert.ok(result.notes[i].start - result.notes[i - 1].start > 0.4,
      `repeated note ${i} has its own onset (${result.notes[i].start})`);
  }
});

test('real model: note lengths follow the rhythm (quarter / eighth / half)', async () => {
  const melody = [{ midi: 60, beats: 1 }, { midi: 62, beats: 0.5 }, { midi: 64, beats: 0.5 }, { midi: 65, beats: 2 }];
  const { result } = await analyse(melody, { bpm: 100 });
  assert.deepEqual(result.notes.map((n) => n.midi), [60, 62, 64, 65]);
  const beats = result.notes.map((n) => n.dur / 0.6);
  near(beats[0], 1, 0.16, 'quarter');
  near(beats[1], 0.5, 0.12, 'eighth');
  near(beats[2], 0.5, 0.12, 'eighth');
  near(beats[3], 2, 0.25, 'half');
});

test('real model: a hum 28 cents flat is measured and compensated', async () => {
  const melody = [60, 62, 64, 65].map((midi) => ({ midi, beats: 1 }));
  const { result } = await analyse(melody, { detuneCents: -28 });
  assert.deepEqual(result.notes.map((n) => n.midi), [60, 62, 64, 65]);
  near(result.tuningCents, -28, 8, 'tuning estimate');
  for (const n of result.notes) assert.ok(Math.abs(n.cents) < 15, `residual cents ${n.cents}`);
});

test('real model: a weak fundamental is not read an octave high', async () => {
  const melody = [60, 62, 64, 65].map((midi) => ({ midi, beats: 1 }));
  const { result } = await analyse(melody, { partials: [0.18, 0.85, 0.12, 0.05] });
  assert.deepEqual(result.notes.map((n) => n.midi), [60, 62, 64, 65]);
});

test('real model: room noise alone produces no melody', async () => {
  let seed = 9;
  const noise = new Float32Array(44100 * 2);
  for (let i = 0; i < noise.length; i++) {
    seed = (seed * 16807) % 2147483647;
    noise[i] = ((seed / 2147483647) * 2 - 1) * 0.05;
  }
  const res = await notesFromBasicPitch({ samples: noise, sampleRate: 44100 }, transcribe, { minDur: 0.075 });
  assert.equal(res.notes.length, 0);
});

test('real model: the recorded hum fixture transcribes the same melody as before', async () => {
  const wav = readWav();
  const ai = await notesFromBasicPitch(wav, transcribe, { minDur: 0.075 });
  const yin = analyzeHum(wav, { minDur: 0.075 });
  const expected = [60, 60, 67, 67, 69, 69, 67, 65, 65, 64, 64, 62, 62, 60, 60, 60, 67, 67, 69, 69, 67, 65, 65, 64, 64, 62, 62, 60];
  assert.deepEqual(ai.notes.map((n) => n.midi), expected);
  assert.deepEqual(yin.notes.map((n) => n.midi), expected, 'the YIN reference agrees');
  near(ai.tuningCents, yin.tuningCents, 10, 'both agree the recording is in tune');
  assert.equal(ai.key.tonic, 'C');
  assert.equal(ai.key.mode, 'major');
  // The AI onsets sit on the recording's real note attacks (YIN trails them).
  near(ai.notes[0].start, 0.3, 0.08, 'first attack');
  assert.ok(ai.notes[0].start > yin.notes[0].start, 'AI onset is later than YIN\'s smeared start');
});

/* -------------------------- backend retry (webgl) -------------------------- */

/**
 * A stand-in browser runtime: `webgl` answers with whatever `webglOutput` says
 * and, once the engine switches it, `cpu` answers with a real decode track.
 */
function fakeRuntime({ webglOutput }) {
  const noteFrames = [];
  for (let i = 0; i < 60; i++) noteFrames.push(frameAt(60));
  const real = track(noteFrames);
  const calls = { setBackend: [], transcribe: 0 };
  const runtime = {
    backend: 'webgl',
    tf: {
      async setBackend(name) { calls.setBackend.push(name); runtime.backend = name; return true; },
      async ready() {}
    },
    async transcribe(samples, report) {
      calls.transcribe += 1;
      if (report) report(1);
      return runtime.backend === 'webgl' ? webglOutput() : real;
    }
  };
  return { runtime, calls };
}

test('a WebGL run that hears nothing is retried on the CPU backend', async () => {
  // Some drivers run the graph model to near-silent activations: the first
  // (webgl) pass finds no note at all on audio the model can hear. The engine
  // must redo the same take on the CPU instead of dropping to the YIN engine.
  const melody = [{ midi: 60, beats: 1 }, { midi: 62, beats: 1 }, { midi: 64, beats: 1 }];
  const wav = synthHumWav(melody, { bpm: 96 });
  const { runtime, calls } = fakeRuntime({ webglOutput: () => ({ frames: [], onsets: [], contours: [] }) });
  const result = await analyzeHumAI(wav, { minDur: 0.075, runtime });
  assert.deepEqual(calls.setBackend, ['cpu'], 'switched to the CPU once');
  assert.equal(result.engine, 'basic-pitch', `engine ${result.engine} (${result.fallbackReason})`);
  assert.ok(!result.fallback, 'not a YIN fallback');
  assert.equal(result.backend, 'cpu');
  assert.deepEqual(result.notes.map((n) => n.midi), [60]);
});

test('a WebGL run that works is not repeated on the CPU', async () => {
  const melody = [{ midi: 60, beats: 1 }, { midi: 62, beats: 1 }, { midi: 64, beats: 1 }];
  const wav = synthHumWav(melody, { bpm: 96 });
  const frames = [];
  for (let i = 0; i < 60; i++) frames.push(frameAt(60));
  const { runtime, calls } = fakeRuntime({ webglOutput: () => track(frames) });
  const result = await analyzeHumAI(wav, { minDur: 0.075, runtime });
  assert.deepEqual(calls.setBackend, [], 'no backend switch');
  assert.equal(calls.transcribe, 1, 'one pass');
  assert.equal(result.engine, 'basic-pitch');
  assert.equal(result.backend, 'webgl');
});

test('audio is prepared at the model rate (22050 Hz mono)', () => {
  const sr = 44100;
  const stereo = {
    sampleRate: sr,
    length: sr,
    numberOfChannels: 2,
    getChannelData: (c) => {
      const arr = new Float32Array(sr);
      for (let i = 0; i < sr; i++) arr[i] = Math.sin(2 * Math.PI * 220 * i / sr) * (c === 0 ? 0.5 : 0.5);
      return arr;
    }
  };
  const prepared = prepareAudio(stereo);
  near(prepared.length, BP_SAMPLE_RATE, 2, 'one second at 22050');
  assert.ok(prepared instanceof Float32Array);
});
