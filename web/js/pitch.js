/* HumScore — monophonic pitch detection (YIN) and hum analysis
 * Pure, DOM-free: accepts a Float32Array or an AudioBuffer-like object.
 */

export const ANALYSIS_RATE = 11025;

export function toMono(input) {
  if (!input) return null;
  if (typeof input.getChannelData === 'function') {
    const sr = input.sampleRate;
    const n = input.length;
    const ch = input.numberOfChannels || 1;
    const out = new Float32Array(n);
    if (ch === 1) out.set(input.getChannelData(0));
    else {
      const chans = [];
      for (let c = 0; c < ch; c++) chans.push(input.getChannelData(c));
      for (let i = 0; i < n; i++) {
        let s = 0;
        for (let c = 0; c < ch; c++) s += chans[c][i];
        out[i] = s / ch;
      }
    }
    return { samples: out, sampleRate: sr };
  }
  if (input.samples) return { samples: input.samples, sampleRate: input.sampleRate || ANALYSIS_RATE };
  if (input instanceof Float32Array) return { samples: input, sampleRate: ANALYSIS_RATE };
  return null;
}

export function resample(samples, fromRate, toRate) {
  if (!samples || fromRate === toRate) return samples;
  const ratio = fromRate / toRate;
  const outLen = Math.floor(samples.length / ratio);
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(samples.length - 1, i0 + 1);
    const frac = pos - i0;
    out[i] = samples[i0] * (1 - frac) + samples[i1] * frac;
  }
  return out;
}

export function rmsOf(frame) {
  let sum = 0;
  for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
  return Math.sqrt(sum / frame.length);
}

/**
 * YIN fundamental-frequency estimation for one frame.
 * @returns {{freq:number, clarity:number, rms:number}}
 */
export function yin(frame, sampleRate, { minFreq = 65, maxFreq = 1200, threshold = 0.14 } = {}) {
  const n = frame.length;
  const rms = rmsOf(frame);
  let tauMin = Math.max(2, Math.floor(sampleRate / maxFreq));
  let tauMax = Math.min(Math.ceil(sampleRate / minFreq), Math.floor(n / 2));
  const w = n - tauMax;
  if (w < 64) return { freq: 0, clarity: 0, rms };

  // Remove DC offset.
  let mean = 0;
  for (let i = 0; i < n; i++) mean += frame[i];
  mean /= n;
  const buf = new Float32Array(n);
  for (let i = 0; i < n; i++) buf[i] = frame[i] - mean;

  const d = new Float32Array(tauMax + 1);
  for (let tau = 1; tau <= tauMax; tau++) {
    let sum = 0;
    for (let j = 0; j < w; j++) {
      const diff = buf[j] - buf[j + tau];
      sum += diff * diff;
    }
    d[tau] = sum;
  }
  // Cumulative mean normalised difference.
  const cmnd = new Float32Array(tauMax + 1);
  cmnd[0] = 1;
  let running = 0;
  for (let tau = 1; tau <= tauMax; tau++) {
    running += d[tau];
    cmnd[tau] = running === 0 ? 1 : d[tau] * tau / running;
  }

  let tauEst = -1;
  for (let tau = tauMin; tau <= tauMax; tau++) {
    if (cmnd[tau] < threshold) {
      while (tau + 1 <= tauMax && cmnd[tau + 1] < cmnd[tau]) tau++;
      tauEst = tau;
      break;
    }
  }
  if (tauEst === -1) {
    // fall back to the global minimum below 0.6
    let best = -1;
    let bestVal = 0.6;
    for (let tau = tauMin; tau <= tauMax; tau++) {
      if (cmnd[tau] < bestVal) { bestVal = cmnd[tau]; best = tau; }
    }
    if (best === -1) return { freq: 0, clarity: Math.max(0, 1 - cmnd[tauMin] || 0), rms };
    tauEst = best;
  }

  // Parabolic interpolation around the chosen minimum.
  let betterTau = tauEst;
  if (tauEst > 1 && tauEst < tauMax) {
    const s0 = cmnd[tauEst - 1], s1 = cmnd[tauEst], s2 = cmnd[tauEst + 1];
    const denom = 2 * (2 * s1 - s2 - s0);
    if (denom !== 0) betterTau = tauEst + (s2 - s0) / denom;
  }
  const clarity = Math.max(0, Math.min(1, 1 - cmnd[tauEst]));
  const freq = sampleRate / betterTau;
  if (!isFinite(freq) || freq < minFreq * 0.9 || freq > maxFreq * 1.1) {
    return { freq: 0, clarity, rms };
  }
  return { freq, clarity, rms };
}

export function hzToMidi(f) {
  return 69 + 12 * Math.log2(f / 440);
}

export function midiToHz(m) {
  return 440 * Math.pow(2, (m - 69) / 12);
}

function median(values) {
  if (!values.length) return 0;
  const a = values.slice().sort((x, y) => x - y);
  const mid = a.length >> 1;
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}

function percentile(values, p) {
  if (!values.length) return 0;
  const a = values.slice().sort((x, y) => x - y);
  const idx = Math.min(a.length - 1, Math.max(0, Math.round((a.length - 1) * p)));
  return a[idx];
}

/**
 * Frame-by-frame pitch track.
 */
export function pitchTrack(input, {
  frameSize = 1024, hop = 0.01, minFreq = 65, maxFreq = 1200, gate = null
} = {}) {
  const mono = toMono(input);
  if (!mono) return { frames: [], rms: [], sampleRate: ANALYSIS_RATE };
  const samples = resample(mono.samples, mono.sampleRate, ANALYSIS_RATE);
  const sr = ANALYSIS_RATE;
  const hopSamples = Math.max(1, Math.round(hop * sr));
  const frames = [];
  const rmsList = [];
  for (let start = 0; start + frameSize <= samples.length; start += hopSamples) {
    const frame = samples.subarray(start, start + frameSize);
    const { freq, clarity, rms } = yin(frame, sr, { minFreq, maxFreq });
    rmsList.push(rms);
    frames.push({ t: start / sr, freq, clarity, rms, midi: freq > 0 ? hzToMidi(freq) : 0 });
  }
  let gateValue = gate;
  if (gateValue == null) {
    const p95 = percentile(rmsList, 0.95);
    gateValue = Math.max(0.0035, p95 * 0.09);
  }
  for (const f of frames) {
    f.voiced = f.freq > 0 && f.clarity > 0.5 && f.rms > gateValue;
    if (!f.voiced) f.midi = 0;
  }
  return { frames, sampleRate: sr, gate: gateValue };
}

/** Median-smooth the MIDI track to remove vibrato wobble. */
export function smoothTrack(frames, halfWindow = 4) {
  const out = frames.map(f => ({ ...f }));
  for (let i = 0; i < out.length; i++) {
    if (!out[i].voiced) continue;
    const vals = [];
    for (let j = i - halfWindow; j <= i + halfWindow; j++) {
      if (j >= 0 && j < out.length && out[j].voiced) vals.push(out[j].midi);
    }
    if (vals.length >= 2) out[i].midi = median(vals);
  }
  return out;
}

/** Group a pitch track into stable note segments. */
export function segmentTrack(frames, { splitSemis = 0.9, minDur = 0.06, gapClose = 0.05 } = {}) {
  const smooth = smoothTrack(frames, 4);
  const segments = [];
  let cur = null;
  let deviating = 0;

  const close = (endTime) => {
    if (cur && endTime > cur.start + 0.01) {
      cur.end = endTime;
      cur.dur = cur.end - cur.start;
      // Trim the attack/release frames: the middle of the segment carries the pitch.
      const mid = cur.midis.length >= 5 ? cur.midis.slice(2, -2) : cur.midis;
      cur.midi = median(mid);
      cur.clarity = cur.clarities.reduce((a, b) => a + b, 0) / cur.clarities.length;
      delete cur.midis;
      delete cur.clarities;
      segments.push(cur);
    }
    cur = null;
  };

  for (const f of smooth) {
    if (!f.voiced) {
      if (cur && f.t - cur.lastVoiced > gapClose) close(cur.lastVoiced + 0.012);
      continue;
    }
    if (!cur) {
      cur = { start: f.t, lastVoiced: f.t, midis: [f.midi], clarities: [f.clarity] };
      deviating = 0;
      continue;
    }
    // A pitch change must persist for a few frames (vibrato must not split notes).
    const runningMedian = median(cur.midis.slice(-15));
    if (Math.abs(f.midi - runningMedian) > splitSemis) {
      deviating += 1;
      if (deviating >= 3) {
        close(f.t);
        cur = { start: f.t, lastVoiced: f.t, midis: [f.midi], clarities: [f.clarity] };
        deviating = 0;
      }
      continue;
    }
    deviating = 0;
    cur.midis.push(f.midi);
    cur.clarities.push(f.clarity);
    cur.lastVoiced = f.t;
  }
  if (cur) close(cur.lastVoiced + 0.01);

  return segments
    .filter(s => s.dur >= minDur)
    .map(s => {
      const midi = Math.round(s.midi);
      return {
        start: +s.start.toFixed(4),
        dur: +s.dur.toFixed(4),
        midi,
        cents: Math.round((s.midi - midi) * 100),
        confidence: +Math.min(1, Math.max(0, s.clarity)).toFixed(2),
        freq: +midiToHz(s.midi).toFixed(2)
      };
    });
}

const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
const PC_SHARP = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const PC_FLAT = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];

function corr(a, b) {
  const n = a.length;
  const ma = a.reduce((x, y) => x + y, 0) / n;
  const mb = b.reduce((x, y) => x + y, 0) / n;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) {
    num += (a[i] - ma) * (b[i] - mb);
    da += (a[i] - ma) ** 2;
    db += (b[i] - mb) ** 2;
  }
  return (da && db) ? num / Math.sqrt(da * db) : 0;
}

/**
 * Estimate the most likely tonic and mode from detected notes.
 * @returns {{tonic:string, mode:'major'|'minor', confidence:number, candidates:Array}}
 */
export function estimateKey(notes) {
  const hist = new Array(12).fill(0);
  if (!notes || !notes.length) return { tonic: 'C', mode: 'major', confidence: 0, candidates: [] };
  notes.forEach((n, i) => {
    const pc = ((n.midi % 12) + 12) % 12;
    const weight = Math.sqrt(Math.max(0.1, n.dur || 0.3)) * (i === notes.length - 1 ? 2.2 : i === 0 ? 1.5 : 1);
    hist[pc] += weight;
  });
  const max = Math.max(...hist) || 1;
  const normalized = hist.map(v => v / max);

  const candidates = [];
  for (let tonic = 0; tonic < 12; tonic++) {
    for (const mode of ['major', 'minor']) {
      const profile = mode === 'major' ? MAJOR_PROFILE : MINOR_PROFILE;
      const rotated = new Array(12);
      for (let i = 0; i < 12; i++) rotated[i] = profile[(i - tonic + 12) % 12];
      const score = corr(normalized, rotated) + (hist[tonic] / max) * 0.35;
      candidates.push({ tonicPc: tonic, mode, score });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  const best = candidates[0];
  const fifths = best.mode === 'minor' ? ((best.tonicPc + 3) % 12 > 6 ? best.tonicPc + 3 - 12 : best.tonicPc + 3) : best.tonicPc;
  const useFlat = best.mode === 'minor'
    ? [10, 5, 0, 7].includes(best.tonicPc) // Bb, F, C, G minor → flats
    : [5, 10, 3, 8, 1].includes(best.tonicPc); // F, Bb, Eb, Ab, Db
  const name = useFlat ? PC_FLAT[best.tonicPc] : PC_SHARP[best.tonicPc];
  const sorted = [...candidates].sort((a, b) => b.score - a.score);
  return {
    tonic: name,
    tonicPc: best.tonicPc,
    mode: best.mode,
    confidence: +Math.max(0, Math.min(1, (best.score - 0.25) / 0.7)).toFixed(2),
    candidates: sorted.slice(0, 6).map(c => ({
      tonic: (c.mode === 'minor' ? [10, 5, 0, 7].includes(c.tonicPc) : [5, 10, 3, 8, 1].includes(c.tonicPc))
        ? PC_FLAT[c.tonicPc] : PC_SHARP[c.tonicPc],
      mode: c.mode,
      score: +c.score.toFixed(3)
    }))
  };
}

/** Pick a base register for the tonic that keeps the melody near the staff. */
export function chooseTonicMidi(notes, tonicPc) {
  if (!notes || !notes.length) return 60 + tonicPc;
  const midis = notes.map(n => n.midi).sort((a, b) => a - b);
  const med = midis[midis.length >> 1];
  let best = null;
  for (let oct = 2; oct <= 6; oct++) {
    const m = 12 * (oct + 1) + tonicPc;
    const score = Math.abs((med - m) - 7); // tonic about a fifth below the median
    if (!best || score < best.score) best = { midi: m, score };
  }
  return best.midi;
}

/**
 * Full pipeline: audio samples → note events → key guess.
 */
export function analyzeHum(input, opts = { minDur: 0.09 }) {
  const track = pitchTrack(input, opts);
  const segments = segmentTrack(track.frames, opts);
  // convert seconds to relative to the first voiced frame (trim leading silence)
  const firstT = segments.length ? segments[0].start : 0;
  const shifted = segments.map(s => ({ ...s, start: +Math.max(0, s.start - firstT).toFixed(4) }));
  const key = estimateKey(shifted.map(s => ({ midi: s.midi, dur: s.dur })));
  return { notes: shifted, key, gate: track.gate, frames: track.frames.length };
}

/** Generate a synthetic humming WAV (16-bit PCM) for tests and demos. */
export function synthHumWav(notes, { bpm = 96, sampleRate = 44100, vibrato = 0.35, breath = 0.02, seed = 7 } = {}) {
  const spb = 60 / bpm;
  const total = notes.reduce((a, n) => a + n.beats, 0) * spb + 0.6;
  const n = Math.ceil(total * sampleRate);
  const samples = new Float32Array(n);
  let rand = seed;
  const rnd = () => (rand = (rand * 16807) % 2147483647) / 2147483647;
  let pos = 0.3;
  for (const note of notes) {
    const dur = note.beats * spb;
    const freq = 440 * Math.pow(2, ((note.midi ?? 69) - 69) / 12);
    // Keep the rhythmic grid exact; articulate by releasing slightly early.
    const sounding = Math.max(0.05, dur - 0.12);
    const len = Math.ceil(sounding * sampleRate);
    const startS = Math.floor(pos * sampleRate);
    let phase = 0;
    for (let i = 0; i < len && startS + i < n; i++) {
      const t = i / sampleRate;
      const env = Math.min(1, t / 0.025) * Math.min(1, (sounding - t) / 0.06);
      const vib = 1 + vibrato / 100 * Math.sin(2 * Math.PI * 5.3 * t) * Math.min(1, t / 0.25);
      phase += 2 * Math.PI * freq * vib / sampleRate;
      let s = Math.sin(phase) * 0.55 + Math.sin(2 * phase) * 0.22 + Math.sin(3 * phase) * 0.12 + Math.sin(4 * phase) * 0.05;
      s += (rnd() - 0.5) * breath;
      samples[startS + i] += s * env * 0.42;
    }
    pos += dur;
  }
  return { samples, sampleRate };
}

export function encodeWav(samples, sampleRate = 44100, channels = 1) {
  const len = samples.length;
  const buffer = new ArrayBuffer(44 + len * 2);
  const view = new DataView(buffer);
  const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + len * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, len * 2, true);
  let off = 44;
  for (let i = 0; i < len; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    off += 2;
  }
  return buffer;
}
