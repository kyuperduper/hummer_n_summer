/* HumScore — Spotify Basic Pitch AI transcription engine
 *
 * Replaces the YIN heuristic with Spotify's Basic Pitch (CNN) model, tuned for
 * a single hummed melody:
 *   1. the recording is band-limited and resampled to the model's 22050 Hz mono,
 *   2. the model returns piano-roll frames, onsets and pitch contours,
 *   3. the frames are decoded to ONE melody line (harmonic ghosts removed),
 *      onsets split repeated notes ("따-따"), contours give sub-semitone cents,
 *   4. the notes are rounded with the same global tuning compensation and key
 *      estimation the score pipeline (reflow.js) already expects.
 *
 * Pure decode functions run in Node for tests; the model runtime is bundled
 * locally under web/vendor/basic-pitch/ (no CDN) and loaded lazily in browser.
 */
import {
  analyzeHum, bandLimit, resample, toMono, estimateTuningCents, estimateKey,
  midiToHz, weightedMedian
} from './pitch.js';

/* ------------------------------ model constants ------------------------------ */
export const BP_SAMPLE_RATE = 22050;
const FFT_HOP = 256;
const ANNOTATIONS_FPS = BP_SAMPLE_RATE / FFT_HOP; // 86.13 frames / second
const WINDOW_SECONDS = 2;
const WINDOW_FRAMES = Math.round(ANNOTATIONS_FPS * WINDOW_SECONDS); // 172
const AUDIO_WINDOW_SAMPLES = BP_SAMPLE_RATE * WINDOW_SECONDS - FFT_HOP;
/** Seconds of frame grid the model trims at the head of each 2 s window. */
const WINDOW_OFFSET = (FFT_HOP / BP_SAMPLE_RATE) * (WINDOW_FRAMES - AUDIO_WINDOW_SAMPLES / FFT_HOP) + 0.0018;
/** Model pitch bin 0 is MIDI 21 (27.5 Hz); contours run at 3 bins per semitone. */
const MIDI_OFFSET = 21;
const CONTOURS_PER_SEMITONE = 3;
/** Contour bin offset measured against pure tones: a bin's centre sits 1/3 semitone above its index. */
const CONTOUR_BIN_OFFSET = 1;
/** Model's baseline activation for a pitch bin nobody is singing (softmax floor). */
const CONTOUR_FLOOR = 0.105;

export const BP_FRAME_SECONDS = FFT_HOP / BP_SAMPLE_RATE; // ≈ 0.01161 s

/** Absolute time (seconds) of an annotation frame, as basic-pitch maps it. */
export function bpFrameTime(index) {
  return index * BP_FRAME_SECONDS - WINDOW_OFFSET * Math.floor(index / WINDOW_FRAMES);
}

/* ------------------------------ contour cents ------------------------------ */

/**
 * Sub-semitone pitch of one frame, read from the pitch contour around `midi`.
 * The contour is a 1/3-semitone grid; parabolic interpolation of the peak plus
 * the measured bin offset gives cents accurate to a few cents.
 * @returns {{cents:number, peak:number, offsetSemis:number}}
 */
export function contourPitch(contourRow, midi, { searchBins = 3 } = {}) {
  if (!contourRow) return { cents: 0, peak: 0, offsetSemis: 0 };
  const base = Math.round((midi - MIDI_OFFSET) * CONTOURS_PER_SEMITONE) + CONTOUR_BIN_OFFSET;
  let best = base;
  let bestV = -Infinity;
  for (let b = base - searchBins; b <= base + searchBins; b++) {
    const v = contourRow[b] || 0;
    if (v > bestV) { bestV = v; best = b; }
  }
  const y0 = contourRow[best - 1] || 0;
  const y2 = contourRow[best + 1] || 0;
  let delta = 0;
  const denom = 2 * (2 * bestV - y0 - y2);
  if (Math.abs(denom) > 1e-9) delta = (y2 - y0) / denom;
  delta = Math.max(-0.5, Math.min(0.5, delta));
  const offsetSemis = (best + delta - base) / CONTOURS_PER_SEMITONE;
  return { cents: offsetSemis * 100, peak: bestV, offsetSemis };
}

/** Excess contour energy of a lower octave — a weak but real fundamental. */
function subOctaveEvidence(contourRow, midi) {
  if (!contourRow) return 0;
  const base = Math.round((midi - 12 - MIDI_OFFSET) * CONTOURS_PER_SEMITONE) + CONTOUR_BIN_OFFSET;
  if (base < 2) return 0;
  let peak = 0;
  for (let b = base - 1; b <= base + 1; b++) peak = Math.max(peak, contourRow[b] || 0);
  return Math.max(0, (peak - CONTOUR_FLOOR) / (1 - CONTOUR_FLOOR));
}

/* ------------------------------ monophonic decode ------------------------------ */

/**
 * Decode Basic Pitch output into a single melody line.
 * @param {{frames:number[][], onsets:number[][], contours:number[][]}} output
 * @param {object} opts
 * @returns {{notes:Array, frames:Array, frameCount:number, onsetThresh:number}}
 */
export function decodeBasicPitch(output, {
  minMidi = 38,          // D2 ≈ 73 Hz
  maxMidi = 84,          // C6 ≈ 1046 Hz
  frameFloor = 0.22,     // below this a frame carries no note
  onsetThresh = 0.45,    // an onset peak this strong re-articulates the note
  minDur = 0.07,
  minConfidence = 0.34,  // room noise / breath peaks sit around 0.25, a hummed note above 0.5
  trim = 0.16,           // share of a note dropped at each end as attack/release
  dipRatio = 0.55,       // activation dip that means the same pitch was struck again
  subOctaveRatio = 0.55  // lower-octave bin this strong turns a harmonic reading back down
} = {}) {
  const frames = output.frames || [];
  const onsets = output.onsets || [];
  const contours = output.contours || [];
  const n = frames.length;
  if (!n) return { notes: [], frames: [], frameCount: 0 };
  const lo = Math.max(0, Math.min(87, minMidi - MIDI_OFFSET));
  const hi = Math.max(lo, Math.min(87, maxMidi - MIDI_OFFSET));

  const pitch = new Int16Array(n).fill(-1);
  const act = new Float32Array(n);
  const midiC = new Float32Array(n);

  for (let i = 0; i < n; i++) {
    const row = frames[i];
    if (!row) continue;
    let best = -1;
    let bestV = 0;
    for (let j = lo; j <= hi; j++) {
      const v = row[j] || 0;
      if (v > bestV) { bestV = v; best = j; }
    }
    act[i] = bestV;
    if (best < 0 || bestV < frameFloor) continue;
    let bin = best;
    // A hummed note whose fundamental is weak is read an octave high; the bin
    // an octave below still shows a real fundamental, while a plain harmonic
    // ghost stays at the contour floor.
    const lower = bin - 12;
    if (lower >= lo && (row[lower] || 0) >= subOctaveRatio * bestV &&
        subOctaveEvidence(contours[i], bin + MIDI_OFFSET) > 0.18) {
      bin = lower;
    }
    pitch[i] = bin + MIDI_OFFSET;
    const c = contourPitch(contours[i], pitch[i]);
    // The contour can disagree with the semitone grid by up to half a semitone
    // (the model bins pitch to the nearest key); keep the finer reading.
    midiC[i] = pitch[i] + c.cents / 100;
  }

  // Median filter the pitch track: single-frame flickers at note edges are not
  // melodic movement.
  const smoothed = Int16Array.from(pitch);
  for (let i = 1; i < n - 1; i++) {
    if (pitch[i] < 0) continue;
    const a = pitch[i - 1];
    const b = pitch[i + 1];
    if (a > 0 && b > 0 && a === b && a !== pitch[i]) smoothed[i] = a;
  }

  const segments = [];
  let i = 0;
  while (i < n) {
    if (smoothed[i] < 0) { i += 1; continue; }
    const noteMidi = smoothed[i];
    let j = i;
    while (j + 1 < n && smoothed[j + 1] === noteMidi) j += 1;
    const runStart = i;
    const runEnd = j;
    i = j + 1;

    // Activation peak of this run, and the onset column of its pitch.
    let runPeak = 0;
    for (let k = runStart; k <= runEnd; k++) runPeak = Math.max(runPeak, act[k]);
    if (runPeak < frameFloor) continue;
    const onsetCol = noteMidi - MIDI_OFFSET;

    // Split points inside the run: a sung re-attack ("따-따") and an
    // activation dip are both evidence the same pitch was struck again.
    const splits = [];
    for (let k = runStart + 2; k <= runEnd; k++) {
      const o = (onsets[k] && onsets[k][onsetCol]) || 0;
      const oPrev = (onsets[k - 1] && onsets[k - 1][onsetCol]) || 0;
      const oNext = (onsets[k + 1] && onsets[k + 1][onsetCol]) || 0;
      if (o >= onsetThresh && o >= oPrev && o >= oNext) splits.push(k);
    }
    // A dip in the middle of the same pitch (no onset detected) is a softer
    // articulation: find low-points that recover.
    let k = runStart + 2;
    while (k < runEnd - 1) {
      if (act[k] < runPeak * dipRatio) {
        let low = k;
        while (k <= runEnd - 1 && act[k] < runPeak * dipRatio) { if (act[k] < act[low]) low = k; k += 1; }
        const recovered = act[Math.min(runEnd, k)] > runPeak * 0.7;
        if (recovered && act[low] < runPeak * dipRatio) {
          if (!splits.some(s => Math.abs(s - low) <= 1)) splits.push(low);
        }
      }
      k += 1;
    }
    splits.sort((a, b) => a - b);

    const bounds = [runStart, ...splits, runEnd + 1];
    for (let s = 0; s < bounds.length - 1; s++) {
      const segStart = bounds[s];
      const segEnd = bounds[s + 1] - 1;
      if (segEnd < segStart) continue;
      let peak = 0;
      for (let f = segStart; f <= segEnd; f++) peak = Math.max(peak, act[f]);
      if (peak < frameFloor) continue;

      // Where the note really starts: the onset peak of a sung attack just
      // before/at the first segment, otherwise the frame where this pitch took
      // over from the previous one (a legato change has no onset).
      let startFrame = segStart; // a split point is the onset / dip frame itself
      if (s === 0) {
        let bestO = 0;
        let bestIdx = -1;
        for (let f = Math.max(0, segStart - 2); f <= Math.min(n - 1, segStart + 2); f++) {
          const o = (onsets[f] && onsets[f][onsetCol]) || 0;
          if (o > bestO) { bestO = o; bestIdx = f; }
        }
        if (bestO >= onsetThresh && bestIdx >= 0) startFrame = bestIdx;
      }
      // The model's activation rises about half a frame before the attack.
      const startTime = Math.max(0, bpFrameTime(startFrame) - BP_FRAME_SECONDS * 0.5);
      const lastTime = bpFrameTime(segEnd) + BP_FRAME_SECONDS;
      const dur = Math.max(BP_FRAME_SECONDS, lastTime - startTime);
      if (dur < minDur) continue;

      // Pitch from the stable middle of the note (the edges glide).
      const innerA = segStart + Math.floor((segEnd - segStart) * trim);
      const innerB = segEnd - Math.floor((segEnd - segStart) * trim);
      const vals = [];
      const weights = [];
      for (let f = Math.max(segStart, innerA); f <= Math.min(segEnd, innerB); f++) {
        if (smoothed[f] !== noteMidi && Math.abs((midiC[f] || 0) - noteMidi) > 0.5) continue;
        vals.push(midiC[f] || noteMidi);
        weights.push(Math.max(1e-4, act[f] * act[f]));
      }
      const midiFloat = vals.length ? weightedMedian(vals, weights) : noteMidi;
      let clarity = 0;
      let count = 0;
      for (let f = segStart; f <= segEnd; f++) { clarity += act[f]; count += 1; }
      const confidence = count ? clarity / count : 0;
      if (confidence < minConfidence) continue;

      segments.push({
        start: +startTime.toFixed(4),
        dur: +dur.toFixed(4),
        midiFloat,
        confidence,
        frameStart: segStart,
        frameEnd: segEnd
      });
    }
  }

  // Adjacent segments of the same pitch that ended up touching are one note.
  const merged = [];
  for (const seg of segments) {
    const prev = merged[merged.length - 1];
    if (prev && Math.round(prev.midiFloat) === Math.round(seg.midiFloat) &&
        seg.start - (prev.start + prev.dur) < BP_FRAME_SECONDS * 1.5) {
      const total = prev.dur + seg.dur;
      prev.midiFloat = (prev.midiFloat * prev.dur + seg.midiFloat * seg.dur) / total;
      prev.confidence = Math.max(prev.confidence, seg.confidence);
      prev.dur = +(seg.start + seg.dur - prev.start).toFixed(4);
      prev.frameEnd = seg.frameEnd;
    } else {
      merged.push({ ...seg });
    }
  }

  // The model's frames let go a beat early on short notes (the release ramp
  // falls under the threshold). A hummed melody is legato: close a gap of a
  // few tens of milliseconds up to the next note's start so durations land on
  // the grid a singer actually kept. A repeated note of the same pitch keeps
  // its tiny articulation gap — that gap is what makes it two notes.
  for (let s = 0; s < merged.length - 1; s++) {
    const end = merged[s].start + merged[s].dur;
    const gap = merged[s + 1].start - end;
    const samePitch = Math.round(merged[s].midiFloat) === Math.round(merged[s + 1].midiFloat);
    if (gap > 0 && gap <= 0.13 && !samePitch) {
      merged[s].dur = +(merged[s + 1].start - merged[s].start).toFixed(4);
    }
  }

  // Frame track for the shared tuning estimator (same shape as YIN frames).
  const track = [];
  for (let f = 0; f < n; f++) {
    if (smoothed[f] < 0 || act[f] < frameFloor) {
      track.push({ t: bpFrameTime(f), voiced: false, midi: 0, clarity: 0, rms: 0 });
      continue;
    }
    track.push({
      t: bpFrameTime(f),
      voiced: true,
      midi: midiC[f] || smoothed[f],
      clarity: Math.min(1, act[f]),
      rms: Math.min(1, act[f])
    });
  }

  return { notes: merged, frames: track, frameCount: n, onsetThresh };
}

/* ------------------------------ audio → notes ------------------------------ */

/** Resample any audio input to the 22.05 kHz mono the model expects. */
export function prepareAudio(input) {
  const mono = toMono(input);
  if (!mono) throw new Error('오디오를 읽지 못했습니다');
  const limited = bandLimit(mono.samples, mono.sampleRate, { hpHz: 60, lpHz: 0 });
  const samples = resample(limited, mono.sampleRate, BP_SAMPLE_RATE);
  return samples;
}

/**
 * Run the model (through `transcribe`) on audio and build the note events the
 * score pipeline consumes. `transcribe(samples, onProgress)` must resolve to
 * `{frames, onsets, contours}`.
 */
export async function notesFromBasicPitch(input, transcribe, {
  minDur = 0.075,
  tuningCompensation = true,
  onProgress = null,
  decode: decodeOpts = {}
} = {}) {
  const samples = prepareAudio(input);
  const output = await transcribe(samples, onProgress || (() => {}));
  const decoded = decodeBasicPitch(output, { minDur, ...decodeOpts });
  if (!decoded.notes.length) {
    return { notes: [], key: estimateKey([]), tuningCents: 0, frames: decoded.frameCount, engine: 'basic-pitch' };
  }
  const tuningCents = tuningCompensation ? estimateTuningCents(decoded.frames) : 0;
  const notes = decoded.notes.map((seg) => {
    const corrected = seg.midiFloat - tuningCents / 100;
    const midi = Math.round(corrected);
    return {
      start: seg.start,
      dur: seg.dur,
      midi,
      cents: Math.round((corrected - midi) * 100),
      confidence: +Math.min(1, Math.max(0, seg.confidence)).toFixed(2),
      freq: +midiToHz(midi).toFixed(2)
    };
  });
  const key = estimateKey(notes.map(n => ({ midi: n.midi, dur: n.dur })));
  return {
    notes,
    key,
    tuningCents: +tuningCents.toFixed(1),
    frames: decoded.frameCount,
    engine: 'basic-pitch'
  };
}

/* ------------------------------ browser runtime ------------------------------ */

let runtimePromise = null;

/**
 * Load the locally bundled TensorFlow.js + Basic Pitch runtime and the model
 * weights. Nothing is fetched from a CDN: both live under web/vendor/basic-pitch/.
 * @param {(state:{stage:string, progress?:number}) => void} [onStatus]
 */
export function loadBasicPitchRuntime(onStatus = () => {}) {
  if (!runtimePromise) {
    runtimePromise = initRuntime(onStatus).catch((err) => {
      runtimePromise = null; // let a later attempt try again
      throw err;
    });
  }
  return runtimePromise;
}

async function initRuntime(onStatus = () => {}) {
  onStatus({ stage: 'loading', progress: 0 });
  const mod = await import('../vendor/basic-pitch/basic-pitch.bundle.js');
  const tf = mod.tf;
  if (!tf || !mod.BasicPitch) throw new Error('AI 런타임을 불러오지 못했습니다');

  // WebGL is much faster; CPU is the safe fallback when WebGL is unavailable.
  let backend = 'cpu';
  for (const name of ['webgl', 'cpu']) {
    try {
      const ok = await tf.setBackend(name);
      if (ok === false) continue;
      await tf.ready();
      const probe = tf.tensor1d([1, 2, 3]);
      const sum = probe.sum().dataSync()[0];
      probe.dispose();
      if (sum === 6) { backend = name; break; }
    } catch (err) {
      /* try the next backend */
    }
  }
  const usable = await tf.getBackend();
  if (usable !== 'webgl' && backend === 'webgl') backend = usable || 'cpu';

  const modelUrl = new URL('../vendor/basic-pitch/model/model.json', import.meta.url).href;
  onStatus({ stage: 'loading', progress: 0.05 });
  const model = await tf.loadGraphModel(modelUrl, {
    onProgress: (fraction) => onStatus({ stage: 'loading', progress: 0.05 + 0.95 * Math.min(1, fraction || 0) })
  });
  const pitch = new mod.BasicPitch(Promise.resolve(model));

  return {
    backend,
    tf,
    model,
    async transcribe(samples, onProgress = () => {}) {
      const frames = [];
      const onsets = [];
      const contours = [];
      await pitch.evaluateModel(samples, (f, o, c) => {
        for (const row of f) frames.push(row);
        for (const row of o) onsets.push(row);
        for (const row of c) contours.push(row);
      }, (fraction) => onProgress(Math.min(1, Math.max(0, fraction || 0))));
      return { frames, onsets, contours };
    }
  };
}

/**
 * Full browser analysis: AI model first, YIN only when the model itself cannot
 * be initialised (or the runtime throws while decoding).
 */
export async function analyzeHumAI(input, {
  minDur = 0.09,
  onStatus = () => {},
  ...opts
} = {}) {
  let runtime;
  try {
    runtime = await loadBasicPitchRuntime((state) => onStatus(state.stage, state.progress));
  } catch (err) {
    const fallback = analyzeHum(input, { minDur, ...opts });
    return { ...fallback, engine: 'yin', fallback: true, fallbackReason: (err && err.message) || String(err) };
  }
  try {
    onStatus('analyzing', 0);
    const result = await notesFromBasicPitch(input, (samples, report) => runtime.transcribe(samples, report), {
      minDur,
      tuningCompensation: opts.tuningCompensation,
      onProgress: (fraction) => onStatus('analyzing', fraction),
      decode: opts.decode
    });
    if (!result.notes.length) {
      const fallback = analyzeHum(input, { minDur, ...opts });
      return fallback.notes.length
        ? { ...fallback, engine: 'yin', fallback: true, fallbackReason: 'AI 모델이 멜로디를 찾지 못했습니다', aiFrames: result.frames }
        : { ...result, octaveFixes: 0, gate: null, onset: 0 };
    }
    return { ...result, octaveFixes: 0, gate: null, onset: result.notes[0].start, backend: runtime.backend };
  } catch (err) {
    const fallback = analyzeHum(input, { minDur, ...opts });
    return { ...fallback, engine: 'yin', fallback: true, fallbackReason: (err && err.message) || String(err) };
  }
}
