/* Shared Node helpers for the Basic Pitch tests: the real model runs on
 * TensorFlow.js CPU from the files in node_modules (no network). */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as tf from '@tensorflow/tfjs';
import { BasicPitch } from '@spotify/basic-pitch';

const MODEL_DIR = fileURLToPath(new URL('../node_modules/@spotify/basic-pitch/model', import.meta.url));
const FIXTURE = fileURLToPath(new URL('./fixtures/hum.wav', import.meta.url));

let modelPromise = null;

export function loadNodeModel() {
  if (!modelPromise) {
    modelPromise = (async () => {
      await tf.setBackend('cpu');
      await tf.ready();
      const modelJson = JSON.parse(fs.readFileSync(path.join(MODEL_DIR, 'model.json'), 'utf8'));
      const shard = fs.readFileSync(path.join(MODEL_DIR, 'group1-shard1of1.bin'));
      const weightData = shard.buffer.slice(shard.byteOffset, shard.byteOffset + shard.byteLength);
      const weightSpecs = modelJson.weightsManifest.flatMap((g) => g.weights);
      return tf.loadGraphModel(tf.io.fromMemory({
        modelTopology: modelJson.modelTopology,
        weightSpecs,
        weightData
      }));
    })();
  }
  return modelPromise;
}

/** Real inference on float samples already at 22050 Hz mono. */
export async function transcribe(samples, onProgress = () => {}) {
  const model = await loadNodeModel();
  const bp = new BasicPitch(Promise.resolve(model));
  const frames = [];
  const onsets = [];
  const contours = [];
  await bp.evaluateModel(samples, (f, o, c) => {
    for (const row of f) frames.push(row);
    for (const row of o) onsets.push(row);
    for (const row of c) contours.push(row);
  }, onProgress);
  return { frames, onsets, contours };
}

/** Minimal 16-bit PCM WAV reader for the recorded fixture. */
export function readWav(file = FIXTURE) {
  const buf = fs.readFileSync(file);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let off = 12;
  let sampleRate = 44100;
  let channels = 1;
  let bits = 16;
  let dataOff = 0;
  let dataLen = 0;
  while (off < buf.length - 8) {
    const id = String.fromCharCode(buf[off], buf[off + 1], buf[off + 2], buf[off + 3]);
    const size = view.getUint32(off + 4, true);
    if (id === 'fmt ') {
      channels = view.getUint16(off + 10, true);
      sampleRate = view.getUint32(off + 12, true);
      bits = view.getUint16(off + 22, true);
    }
    if (id === 'data') { dataOff = off + 8; dataLen = size; break; }
    off += 8 + size + (size % 2);
  }
  const bytes = bits / 8;
  const frames = Math.floor(dataLen / bytes / channels);
  const L = new Float32Array(frames);
  const R = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    L[i] = view.getInt16(dataOff + i * bytes * channels, true) / 32768;
    R[i] = channels > 1 ? view.getInt16(dataOff + i * bytes * channels + bytes, true) / 32768 : L[i];
  }
  return { samples: L, second: R, sampleRate, channels };
}
