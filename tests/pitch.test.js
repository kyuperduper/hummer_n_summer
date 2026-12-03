import test from 'node:test';
import assert from 'node:assert/strict';
import {
  yin, hzToMidi, midiToHz, analyzeHum, synthHumWav, segmentTrack, pitchTrack, encodeWav,
  estimateKey, resample
} from '../web/js/pitch.js';

const SR = 44100;

function sineFrame(freq, n = 2048, amp = 0.5, sr = SR) {
  const a = new Float32Array(n);
  for (let i = 0; i < n; i++) a[i] = amp * Math.sin(2 * Math.PI * freq * i / sr);
  return a;
}

test('YIN detects pure sine tones within 12 cents', () => {
  for (const f of [110, 196, 220, 329.63, 440, 659.26, 880]) {
    const frame = sineFrame(f);
    const r = yin(frame, SR);
    const cents = 1200 * Math.log2(r.freq / f);
    assert.ok(Math.abs(cents) < 12, `${f}Hz -> ${r.freq.toFixed(2)} (${cents.toFixed(1)} cents)`);
    assert.ok(r.clarity > 0.7);
  }
});

test('vibrato (±1 semitone, 5.5Hz) is smoothed to the centre pitch', () => {
  const sr = 44100, n = sr * 2, freq = 261.63;
  const a = new Float32Array(n);
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const f = freq * Math.pow(2, (1 / 12) * Math.sin(2 * Math.PI * 5.5 * t));
    phase += 2 * Math.PI * f / sr;
    a[i] = 0.45 * Math.sin(phase);
  }
  const track = pitchTrack({ samples: a, sampleRate: sr }, { frameSize: 1024, gate: 0.01 });
  const segs = segmentTrack(track.frames);
  assert.ok(segs.length >= 1, 'vibrato note is detected as one segment');
  const midi = segs[0].midi;
  const cents = (midi - hzToMidi(freq)) * 100;
  assert.ok(Math.abs(cents) < 45, `vibrato estimate off by ${cents.toFixed(1)} cents`);
});

test('resampling preserves pitch', () => {
  const a = sineFrame(220, SR, 0.5, SR);
  const down = resample(a, SR, 11025);
  const track = pitchTrack({ samples: down, sampleRate: 11025 }, { frameSize: 1024 });
  const voiced = track.frames.filter(f => f.voiced);
  assert.ok(voiced.length > 3);
  const med = voiced[Math.floor(voiced.length / 2)].midi;
  assert.ok(Math.abs(med - hzToMidi(220)) < 0.3);
});

test('silence produces no notes', () => {
  const silence = new Float32Array(SR);
  const res = analyzeHum({ samples: silence, sampleRate: SR });
  assert.equal(res.notes.length, 0);
});

test('synthetic hum is transcribed to the right pitches and key', () => {
  // Simple C-major children's melody fragment
  const melody = [
    { midi: 60, beats: 1 }, { midi: 62, beats: 1 }, { midi: 64, beats: 1 },
    { midi: 65, beats: 2 }, { midi: 64, beats: 1 }, { midi: 62, beats: 1 },
    { midi: 60, beats: 2 }
  ];
  const { samples, sampleRate } = synthHumWav(melody, { bpm: 100 });
  const res = analyzeHum({ samples, sampleRate }, { minDur: 0.06 });
  const detected = res.notes.map(n => n.midi);
  assert.ok(detected.length >= 6, `detected ${detected.length} notes: ${detected}`);
  const expected = melody.map(m => m.midi);
  // compare the core pitch sequence (allow a leading/trailing artefact)
  const core = detected.filter(m => expected.includes(m));
  assert.ok(core.length >= 6);
  for (const m of expected) assert.ok(detected.includes(m), `missing ${m}`);
  assert.equal(res.key.tonic, 'C');
  assert.equal(res.key.mode, 'major');
});

test('key estimation prefers the tonic of a scale run', () => {
  const notes = [60, 62, 64, 65, 67, 69, 71, 72].map((m, i) => ({ midi: m, dur: i === 7 ? 1.2 : 0.5 }));
  const key = estimateKey(notes);
  assert.equal(key.tonic, 'C');
  assert.equal(key.mode, 'major');
  const gNotes = [67, 69, 71, 72, 74, 76, 78, 79].map(m => ({ midi: m, dur: 0.5 }));
  assert.equal(estimateKey(gNotes).tonic, 'G');
});

test('WAV encoder produces a valid 16-bit PCM header', () => {
  const { samples, sampleRate } = synthHumWav([{ midi: 69, beats: 1 }]);
  const buf = encodeWav(samples, sampleRate);
  const view = new DataView(buf);
  const str = (o, n) => String.fromCharCode(...new Uint8Array(buf, o, n));
  assert.equal(str(0, 4), 'RIFF');
  assert.equal(str(8, 4), 'WAVE');
  assert.equal(str(36, 4), 'data');
  assert.equal(view.getUint16(22, true), 1);
  assert.equal(Math.round(view.getUint32(24, true)), 44100);
  assert.equal(view.getUint32(40, true), samples.length * 2);
});
