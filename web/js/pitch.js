/* HumScore — monophonic pitch detection (YIN) and hum analysis
 * Pure, DOM-free: accepts a Float32Array or an AudioBuffer-like object.
 */

export const ANALYSIS_RATE = 11025;

/** The band a human hum lives in: below/above it is rumble, hiss or room noise. */
export const HUM_BAND = { hpHz: 70, lpHz: 1200 };
/** Pitch search range (Hz) for humming voices — low male hum to high female hum. */
export const HUM_PITCH_RANGE = { minFreq: 70, maxFreq: 1000 };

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

/**
 * 2nd-order (RBJ cookbook) biquad coefficients.
 * @returns {{b0:number,b1:number,b2:number,a1:number,a2:number}}
 */
export function biquadCoeffs(type, freq, sampleRate, q = Math.SQRT1_2) {
  const w0 = 2 * Math.PI * Math.min(Math.max(freq, 1), sampleRate * 0.45) / sampleRate;
  const cos = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha;
  let b0, b1, b2;
  if (type === 'highpass') {
    b0 = (1 + cos) / 2; b1 = -(1 + cos); b2 = (1 + cos) / 2;
  } else if (type === 'lowpass') {
    b0 = (1 - cos) / 2; b1 = 1 - cos; b2 = (1 - cos) / 2;
  } else {
    b0 = alpha; b1 = 0; b2 = -alpha;
  }
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: -2 * cos / a0, a2: (1 - alpha) / a0 };
}

export function applyBiquad(samples, c) {
  const out = new Float32Array(samples.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < samples.length; i++) {
    const x0 = samples[i];
    const y0 = c.b0 * x0 + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2;
    out[i] = y0;
    x2 = x1; x1 = x0;
    y2 = y1; y1 = y0;
  }
  return out;
}

/**
 * Band-limit a recording to the hum range: cascaded high-pass sections kill
 * sub-70Hz rumble (handling noise, desk thumps, room modes) and a low-pass
 * kills hiss and sibilance above the voice. Both keep the fundamental and its
 * first harmonics intact, which is what YIN needs.
 */
export function bandLimit(samples, sampleRate, { hpHz = HUM_BAND.hpHz, lpHz = HUM_BAND.lpHz } = {}) {
  if (!samples || !samples.length) return samples;
  let out = samples;
  if (hpHz > 0) {
    // Two cascaded 2nd-order sections: a phone's handling rumble sits an octave
    // below the hum band, where one section only takes off ~10 dB.
    const hp = biquadCoeffs('highpass', hpHz, sampleRate);
    out = applyBiquad(applyBiquad(out, hp), hp);
  }
  if (lpHz > 0) out = applyBiquad(out, biquadCoeffs('lowpass', lpHz, sampleRate));
  return out;
}

/** Magnitude of one frequency in a frame (Goertzel) — cheap enough per frame. */
export function goertzelMag(samples, freq, sampleRate, win = null) {
  if (!(freq > 0) || freq >= sampleRate / 2) return 0;
  const w = 2 * Math.PI * freq / sampleRate;
  const coeff = 2 * Math.cos(w);
  let s1 = 0, s2 = 0;
  for (let i = 0; i < samples.length; i++) {
    const x = win ? samples[i] * win[i] : samples[i];
    const s0 = x + coeff * s1 - s2;
    s2 = s1;
    s1 = s0;
  }
  return Math.sqrt(Math.max(0, s1 * s1 + s2 * s2 - coeff * s1 * s2));
}

const hannCache = new Map();
export function hannWindow(n) {
  if (hannCache.has(n)) return hannCache.get(n);
  const win = new Float32Array(n);
  for (let i = 0; i < n; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / Math.max(1, n - 1));
  hannCache.set(n, win);
  return win;
}

/**
 * How much energy sits at half of the detected frequency. A hum whose
 * fundamental is much weaker than its second harmonic is read an octave high by
 * YIN; the real fundamental still shows up at f/2, so this ratio tells the
 * octave stage that the lower reading is the true one.
 */
export function subOctaveEvidence(frame, freq, sampleRate, win = null) {
  const half = freq / 2;
  if (!(half > 45)) return 0;
  const full = goertzelMag(frame, freq, sampleRate, win);
  if (full <= 0) return 0;
  return goertzelMag(frame, half, sampleRate, win) / full;
}

/** Strength of the sub-octave fundamental above which it is treated as real. */
export const SUBOCTAVE_RATIO = 0.08;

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

/** Weighted median — clarity/RMS weighting makes the reading ignore weak frames. */
export function weightedMedian(values, weights) {
  if (!values.length) return 0;
  const pairs = values.map((v, i) => [v, Math.max(1e-9, (weights && weights[i]) || 1)]);
  pairs.sort((a, b) => a[0] - b[0]);
  let total = 0;
  for (const [, w] of pairs) total += w;
  let acc = 0;
  for (const [v, w] of pairs) {
    acc += w;
    if (acc >= total / 2) return v;
  }
  return pairs[pairs.length - 1][0];
}

/**
 * Global tuning compensation: singers hum a few tens of cents off A440, so the
 * whole performance can sit flat (or sharp). Estimate the average deviation in
 * cents with a clarity-weighted circular mean (±50 cent period) and subtract it
 * before notes are rounded, so a melody hummed 30 cents flat is not read as a
 * row of wrong semitones.
 */
export function estimateTuningCents(frames) {
  let sx = 0, sy = 0, weightSum = 0;
  for (const f of frames) {
    if (!f.voiced || !(f.midi > 0)) continue;
    const cents = (f.midi - Math.round(f.midi)) * 100;
    const w = Math.max(0.05, f.clarity) * Math.max(0.2, Math.min(1, f.rms / 0.04));
    const angle = (cents / 100) * 2 * Math.PI;
    sx += Math.cos(angle) * w;
    sy += Math.sin(angle) * w;
    weightSum += w;
  }
  if (!weightSum) return 0;
  const angle = Math.atan2(sy, sx);
  return (angle / (2 * Math.PI)) * 100;
}

/**
 * Octave continuity correction. YIN sometimes locks onto a harmonic (an octave
 * up) or a sub-harmonic (an octave down) for a few frames; the melody line
 * itself does not. Frames are allowed to sit on three octave candidates
 * (0, ±12 semitones) and a Viterbi-style pass picks the path that best follows
 * the local pitch neighbourhood while switching octaves rarely.
 * @returns {{fixes:number}} number of frames moved by an octave
 */
export function correctOctaves(frames, { window = 14, distanceCost = 0.35, switchCost = 0.12, jumpCost = 1.1 } = {}) {
  const voiced = [];
  for (let i = 0; i < frames.length; i++) if (frames[i].voiced && frames[i].freq > 0) voiced.push(i);
  const n = voiced.length;
  if (n < 3) return { fixes: 0 };
  const base = voiced.map(i => frames[i].midi);
  // When the frame carries a real fundamental an octave below the reading, that
  // lower octave is the true pitch; bias the frame there before the median and
  // the path are computed.
  const bias = voiced.map(i => (frames[i].subOctave > SUBOCTAVE_RATIO ? -12 : 0));
  const raw = base.map((m, k) => m + bias[k]);

  // Local reference: a median over the neighbourhood is untouched by an octave
  // error unless the error covers more than half the window.
  const ref = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    const lo = Math.max(0, k - window);
    const hi = Math.min(n - 1, k + window);
    const win = [];
    for (let j = lo; j <= hi; j++) win.push(raw[j]);
    ref[k] = median(win);
  }

  const S = [0, -12, 12];
  const cost = new Float64Array(n * 3);
  const back = new Int8Array(n * 3);
  for (let s = 0; s < 3; s++) {
    cost[s] = distanceCost * Math.abs(raw[0] + S[s] - ref[0]) + (s ? switchCost : 0);
  }
  for (let k = 1; k < n; k++) {
    for (let s = 0; s < 3; s++) {
      const p = raw[k] + S[s];
      const emission = distanceCost * Math.abs(p - ref[k]) + (s ? switchCost : 0);
      let best = Infinity;
      let arg = 0;
      for (let sp = 0; sp < 3; sp++) {
        const q = raw[k - 1] + S[sp];
        const c = cost[(k - 1) * 3 + sp]
          + (sp === s ? 0 : jumpCost)
          + 0.02 * Math.abs(p - q)
          + emission;
        if (c < best) { best = c; arg = sp; }
      }
      cost[k * 3 + s] = best;
      back[k * 3 + s] = arg;
    }
  }
  let state = 0;
  for (let s = 1; s < 3; s++) {
    if (cost[(n - 1) * 3 + s] < cost[(n - 1) * 3 + state]) state = s;
  }
  const choice = new Int8Array(n);
  for (let k = n - 1; k >= 0; k--) {
    choice[k] = state;
    state = back[k * 3 + state];
  }
  let fixes = 0;
  for (let k = 0; k < n; k++) {
    const midi = raw[k] + S[choice[k]];
    if (Math.abs(midi - base[k]) < 0.01) continue;
    const f = frames[voiced[k]];
    f.midi = midi;
    f.freq = midiToHz(midi);
    f.octaveFix = midi - base[k];
    fixes += 1;
  }
  return { fixes };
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
  frameSize = 1024, hop = 0.01, minFreq = HUM_PITCH_RANGE.minFreq, maxFreq = HUM_PITCH_RANGE.maxFreq,
  gate = null, band = true, octaveFix = true
} = {}) {
  const mono = toMono(input);
  if (!mono) return { frames: [], rms: [], sampleRate: ANALYSIS_RATE };
  const limited = band ? bandLimit(mono.samples, mono.sampleRate) : mono.samples;
  const samples = resample(limited, mono.sampleRate, ANALYSIS_RATE);
  const sr = ANALYSIS_RATE;
  const hopSamples = Math.max(1, Math.round(hop * sr));
  const win = hannWindow(frameSize);
  const frames = [];
  const rmsList = [];
  for (let start = 0; start + frameSize <= samples.length; start += hopSamples) {
    const frame = samples.subarray(start, start + frameSize);
    const { freq, clarity, rms } = yin(frame, sr, { minFreq, maxFreq });
    rmsList.push(rms);
    frames.push({
      t: start / sr, freq, clarity, rms,
      midi: freq > 0 ? hzToMidi(freq) : 0,
      subOctave: freq > 0 ? subOctaveEvidence(frame, freq, sr, win) : 0
    });
  }
  let gateValue = gate;
  if (gateValue == null) {
    const p95 = percentile(rmsList, 0.95);
    gateValue = Math.max(0.0035, p95 * 0.09);
  }
  for (const f of frames) {
    f.voiced = f.freq > 0 && f.clarity > 0.60 && f.rms > gateValue;
  }
  let octaveFixes = 0;
  if (octaveFix) octaveFixes = correctOctaves(frames).fixes;
  for (const f of frames) if (!f.voiced) f.midi = 0;
  return { frames, sampleRate: sr, gate: gateValue, octaveFixes };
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
export function segmentTrack(frames, {
  splitSemis = 0.9, minDur = 0.06, gapClose = 0.05, trim = 0.18
} = {}) {
  const smooth = smoothTrack(frames, 4);
  const segments = [];
  let cur = null;
  let deviating = 0;

  // Frames of [start, end] with the attack glide and the release glide (trim %
  // on each side) removed: a hummed note slides into pitch, so the onset and
  // the tail are the least trustworthy part of it.
  const stableFrames = (start, end) => {
    const span = end - start;
    const a = start + span * trim;
    const b = end - span * trim;
    const all = [];
    const inner = [];
    for (const f of smooth) {
      if (!f.voiced || f.t < start || f.t > end) continue;
      all.push(f);
      if (f.t >= a && f.t <= b) inner.push(f);
    }
    return inner.length >= 3 ? inner : all;
  };

  const close = (endTime) => {
    if (cur && endTime > cur.start + 0.01) {
      const stable = stableFrames(cur.start, endTime);
      const midi = weightedMedian(
        stable.map(f => f.midi),
        stable.map(f => Math.max(1e-4, f.clarity * f.clarity * f.rms))
      );
      let clarity = 0;
      for (const f of stable) clarity += f.clarity;
      segments.push({
        start: cur.start,
        end: endTime,
        dur: endTime - cur.start,
        midi,
        clarity: stable.length ? clarity / stable.length : 0
      });
    }
    cur = null;
  };

  for (const f of smooth) {
    if (!f.voiced) {
      if (cur && f.t - cur.lastVoiced > gapClose) close(cur.lastVoiced + 0.012);
      continue;
    }
    if (!cur) {
      cur = { start: f.t, lastVoiced: f.t, midis: [f.midi] };
      deviating = 0;
      continue;
    }
    // A pitch change must persist for a few frames (vibrato must not split notes).
    const runningMedian = median(cur.midis.slice(-15));
    if (Math.abs(f.midi - runningMedian) > splitSemis) {
      deviating += 1;
      if (deviating >= 4) {
        close(f.t);
        cur = { start: f.t, lastVoiced: f.t, midis: [f.midi], peakRms: f.rms, minRms: f.rms, dipped: false };
        deviating = 0;
      }
      continue;
    }
    deviating = 0;
    // Detect syllable re-attack on the same pitch (RMS dip < 42% of peak, then recovery > 62%).
    cur.peakRms = Math.max(cur.peakRms || f.rms, f.rms);
    cur.minRms = Math.min(cur.minRms ?? f.rms, f.rms);
    if (f.t - cur.start > 0.12 && f.rms < cur.peakRms * 0.42) {
      cur.dipped = true;
      cur.dipTime = f.t;
    } else if (cur.dipped && f.rms > cur.peakRms * 0.62 && f.t - cur.start > 0.14) {
      const splitAt = cur.dipTime || f.t;
      close(splitAt);
      cur = { start: splitAt, lastVoiced: f.t, midis: [f.midi], peakRms: f.rms, minRms: f.rms, dipped: false };
      continue;
    }
    cur.midis.push(f.midi);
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
 * Segment starts stay absolute (seconds from the start of the recording) so a
 * start-point change can re-quantise from the same raw events later.
 */
export function analyzeHum(input, opts = { minDur: 0.09 }) {
  const track = pitchTrack(input, opts);
  const tuningCents = opts.tuningCompensation === false ? 0 : estimateTuningCents(track.frames);
  if (tuningCents) {
    for (const f of track.frames) if (f.voiced) f.midi -= tuningCents / 100;
  }
  const segments = segmentTrack(track.frames, opts);
  const key = estimateKey(segments.map(s => ({ midi: s.midi, dur: s.dur })));
  return {
    notes: segments,
    key,
    gate: track.gate,
    frames: track.frames.length,
    octaveFixes: track.octaveFixes || 0,
    tuningCents: +tuningCents.toFixed(1),
    onset: segments.length ? segments[0].start : 0
  };
}

/** Generate a synthetic humming WAV (16-bit PCM) for tests and demos. */
export function synthHumWav(notes, {
  bpm = 96, sampleRate = 44100, vibrato = 0.35, breath = 0.02, seed = 7,
  detuneCents = 0, partials = null, leadIn = 0.3
} = {}) {
  const spb = 60 / bpm;
  const total = notes.reduce((a, n) => a + n.beats, 0) * spb + 0.6;
  const n = Math.ceil(total * sampleRate);
  const samples = new Float32Array(n);
  const gains = partials || [0.55, 0.22, 0.12, 0.05];
  let rand = seed;
  const rnd = () => (rand = (rand * 16807) % 2147483647) / 2147483647;
  let pos = Math.max(0, leadIn);
  for (const note of notes) {
    const dur = note.beats * spb;
    const freq = 440 * Math.pow(2, ((note.midi ?? 69) - 69) / 12) * Math.pow(2, detuneCents / 1200);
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
      let s = 0;
      for (let h = 0; h < gains.length; h++) s += Math.sin((h + 1) * phase) * gains[h];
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

/**
 * Wrap any audio input (AudioBuffer, {samples, sampleRate} or Float32Array)
 * into a 16-bit mono WAV file, downmixing stereo recordings first.
 */
export function wavFromAudio(input) {
  const mono = toMono(input);
  if (!mono || !mono.samples) return null;
  return encodeWav(mono.samples, mono.sampleRate, 1);
}
