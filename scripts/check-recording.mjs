#!/usr/bin/env node
/* 허머앤서머 — 비교 검증 도구
 *
 * 한 녹음 파일을 YIN 기준기와 Basic Pitch 새 디코더에 똑같이 통과시켜
 *   - 음표 수 / 옥타브 튐 / 전역 튜닝 / 음표 열
 * 을 나란히 출력합니다. 실제 사용자 녹음을 저장소에 넣지 않고 확인할 때 씁니다.
 *
 * 사용:
 *   npm run check:recording -- /path/to/hum.wav
 */
import fs from 'node:fs';
import { readWav, transcribe } from '../tests/basic-pitch-node.mjs';
import { notesFromBasicPitch } from '../web/js/basic-pitch-engine.js';
import { analyzeHum } from '../web/js/pitch.js';

const file = process.argv[2];
if (!file) {
  console.error('사용: npm run check:recording -- /path/to/hum.wav');
  process.exit(1);
}
if (!fs.existsSync(file)) {
  console.error(`파일을 찾지 못했습니다: ${file}`);
  process.exit(1);
}

const NAME = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const label = (midi) => `${NAME[((midi % 12) + 12) % 12]}${Math.floor(midi / 12) - 1}`;
const octaveJumps = (notes) => notes.filter((n, i) => i > 0 && Math.abs(n.midi - notes[i - 1].midi) >= 12).length;
const line = (notes) => notes.map((n) => `${n.start.toFixed(2)}+${n.dur.toFixed(2)} ${label(n.midi)}`).join('  ');

const wav = readWav(file);
console.log(`파일  ${file}`);
console.log(`길이  ${(wav.samples.length / wav.sampleRate).toFixed(2)}s · ${wav.sampleRate}Hz · ${wav.channels}ch\n`);

const yin = analyzeHum(wav, { minDur: 0.075 });
console.log(`YIN          음표 ${yin.notes.length} · 옥타브 튐 ${octaveJumps(yin.notes)} · 튜닝 ${yin.tuningCents}c`);
console.log('  ' + line(yin.notes) + '\n');

const t0 = Date.now();
const ai = await notesFromBasicPitch(wav, transcribe, { minDur: 0.075 });
console.log(`Basic Pitch  음표 ${ai.notes.length} · 옥타브 튐 ${octaveJumps(ai.notes)} · 튜닝 ${ai.tuningCents}c · ${ai.key.tonic} ${ai.key.mode} · ${((Date.now() - t0) / 1000).toFixed(1)}s`);
console.log('  ' + line(ai.notes) + '\n');

const octaveSpan = (notes) => {
  const midis = notes.map((n) => n.midi);
  return `${Math.min(...midis)}~${Math.max(...midis)}`;
};
console.log(`음역  YIN ${octaveSpan(yin.notes)} · Basic Pitch ${octaveSpan(ai.notes)}`);
console.log(`판정  옥타브 튐 ${octaveJumps(ai.notes) === 0 ? '없음' : octaveJumps(ai.notes) + '건'} · 음표 ${ai.notes.length}개 (YIN ${yin.notes.length}개)`);
