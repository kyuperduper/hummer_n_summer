import { synthHumWav, encodeWav } from '../web/js/pitch.js';
import fs from 'node:fs';
import path from 'node:path';

const dir = path.join(process.cwd(), 'tests', 'fixtures');
fs.mkdirSync(dir, { recursive: true });

// A long, loopable hum of "작은 별" for the fake microphone.
const melody = [
  [60, 1], [60, 1], [67, 1], [67, 1], [69, 1], [69, 1], [67, 2],
  [65, 1], [65, 1], [64, 1], [64, 1], [62, 1], [62, 1], [60, 2],
  [60, 1], [60, 1], [67, 1], [67, 1], [69, 1], [69, 1], [67, 2],
  [65, 1], [65, 1], [64, 1], [64, 1], [62, 1], [62, 1], [60, 2]
].map(([midi, beats]) => ({ midi, beats }));

const { samples, sampleRate } = synthHumWav(melody, { bpm: 96, vibrato: 0.35 });
const wav = encodeWav(samples, sampleRate);
fs.writeFileSync(path.join(dir, 'hum.wav'), Buffer.from(wav));
console.log('wrote', path.join(dir, 'hum.wav'), (wav.byteLength / 1024 / 1024).toFixed(1) + 'MB');
