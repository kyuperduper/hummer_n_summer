import test from 'node:test';
import assert from 'node:assert/strict';
import { tonicReferenceMidi, referenceLabel } from '../web/js/theory.js';
import { wavFromAudio } from '../web/js/pitch.js';

const KEYS = [
  ['C', 60], ['G', 67], ['D', 62], ['A', 69], ['E', 64], ['B', 71], ['F', 65],
  ['Bb', 70], ['Eb', 63], ['Ab', 68], ['Db', 61], ['F#', 66], ['C#', 61], ['Gb', 66]
];

test('reference pitch is the key tonic in the middle octave (C4 = 60)', () => {
  for (const [tonic, midi] of KEYS) {
    assert.equal(tonicReferenceMidi(tonic, 4), midi, `${tonic}4`);
    assert.equal(tonicReferenceMidi(tonic, 3), midi - 12, `${tonic}3`);
    assert.equal(tonicReferenceMidi(tonic), midi, `${tonic} default octave`);
  }
});

test('minor keys use their own tonic, not the relative major', () => {
  assert.equal(tonicReferenceMidi('A', 4), 69);
  assert.equal(tonicReferenceMidi('A', 3), 57);
  assert.equal(tonicReferenceMidi('C', 4), 60);
  assert.equal(tonicReferenceMidi('F#', 3), 54);
});

test('low reference octave stays inside a hummable male range', () => {
  for (const [tonic] of KEYS) {
    const midi = tonicReferenceMidi(tonic, 3);
    assert.ok(midi >= 48 && midi <= 59, `${tonic}3 -> ${midi}`);
  }
});

test('reference label keeps the spelling of the key', () => {
  assert.equal(referenceLabel('C', 4), 'C4');
  assert.equal(referenceLabel('G', 4), 'G4');
  assert.equal(referenceLabel('G', 3), 'G3');
  assert.equal(referenceLabel('Eb', 4), 'Eb4');
  assert.equal(referenceLabel('Bb', 3), 'Bb3');
  assert.equal(referenceLabel('F#', 4), 'F#4');
  assert.equal(referenceLabel('C#', 4), 'C#4');
  // Enharmonic key keeps its own name even though the pitch is shared.
  assert.equal(referenceLabel('Db', 4), 'Db4');
  assert.equal(tonicReferenceMidi('Db', 4), tonicReferenceMidi('C#', 4));
});

test('unknown tonic falls back to C in the chosen octave', () => {
  assert.equal(tonicReferenceMidi('', 4), 60);
  assert.equal(tonicReferenceMidi('H', 3), 48);
  assert.equal(referenceLabel('', 4), 'C4');
});

function fakeBuffer(channels, sampleRate = 48000) {
  return {
    sampleRate,
    length: channels[0].length,
    numberOfChannels: channels.length,
    getChannelData: (index) => channels[index]
  };
}

test('recording export wraps the raw audio into a mono 16-bit WAV', () => {
  const samples = new Float32Array([0, 1, -1]);
  const wav = wavFromAudio(fakeBuffer([samples], 48000));
  const view = new DataView(wav);
  const str = (o, n) => String.fromCharCode(...new Uint8Array(wav, o, n));
  assert.equal(str(0, 4), 'RIFF');
  assert.equal(str(8, 4), 'WAVE');
  assert.equal(str(36, 4), 'data');
  assert.equal(view.getUint16(20, true), 1, 'PCM');
  assert.equal(view.getUint16(22, true), 1, 'mono');
  assert.equal(view.getUint32(24, true), 48000, 'sample rate');
  assert.equal(view.getUint16(34, true), 16, 'bits per sample');
  assert.equal(view.getUint32(40, true), samples.length * 2, 'data size');
  assert.equal(wav.byteLength, 44 + samples.length * 2);
  assert.equal(view.getInt16(44, true), 0);
  assert.equal(view.getInt16(46, true), 32767);
  assert.equal(view.getInt16(48, true), -32768);
});

test('stereo recording is downmixed instead of duplicated', () => {
  const left = new Float32Array([0.5, 0.5]);
  const right = new Float32Array([0.5, -0.5]);
  const wav = wavFromAudio(fakeBuffer([left, right], 44100));
  const view = new DataView(wav);
  assert.equal(view.getUint16(22, true), 1, 'mono output');
  assert.equal(view.getUint32(40, true), left.length * 2);
  assert.equal(view.getInt16(44, true), 16383);
  assert.equal(view.getInt16(46, true), 0);
});

test('no recording means no wav file', () => {
  assert.equal(wavFromAudio(null), null);
  assert.equal(wavFromAudio({}), null);
});
