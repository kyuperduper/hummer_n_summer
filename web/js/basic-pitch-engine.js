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

/** Defaults for the continuous-track decoder. */
const SMOOTH_RADIUS = 1;        // median filter half-window over the continuous track (3 frames ≈ 35 ms)
const SPLIT_SEMIS = 0.75;       // how far the pitch must leave the note before a new one starts
const SPLIT_FRAMES = 3;         // ...and for how many frames it must stay there (≈35 ms)
const OCTAVE_WINDOW = 12;       // voiced frames either side used as the local pitch reference
const OCTAVE_RUN_MAX = 8;       // an octave slip longer than this (≈93 ms) is treated as a real leap
const MIN_NOTE_SECONDS = 0.18;  // shorter fragments are slurs/flicker, not notes
const GLIDE_MAX_SECONDS = 0.22; // a brief in-between pitch this short is the slide between two notes
const REPEAT_ONSET = 0.8;       // an onset this strong on the same pitch is a real re-articulation

/** Median of an array of numbers (NaN for an empty window). */
export function medianOf(values) {
  const list = Array.from(values).filter((v) => v === v).sort((a, b) => a - b);
  if (!list.length) return NaN;
  const mid = list.length >> 1;
  return list.length % 2 ? list[mid] : (list[mid - 1] + list[mid]) / 2;
}

/**
 * Decode Basic Pitch output into a single melody line.
 *
 * The model's piano roll is discrete: a note hummed between two semitones
 * alternates between neighbouring bins frame by frame (B2-C3-B2-C3), and a
 * brief harmonic reading jumps an octave or two. So the decoder never segments
 * the discrete bins. Instead it builds one continuous MIDI track
 * (`midi + contour offset`), removes octave slips against the local median,
 * estimates and subtracts the performance's global tuning, smooths that track,
 * and only then splits it — with hysteresis plus onsets, never on a single
 * frame of doubt.
 *
 * @param {{frames:number[][], onsets:number[][], contours:number[][]}} output
 * @param {object} opts
 * @returns {{notes:Array, frames:Array, frameCount:number, onsetThresh:number,
 *            tuningCents:number, octaveFixes:number}}
 */
export function decodeBasicPitch(output, {
  minMidi = 38,          // D2 ≈ 73 Hz
  maxMidi = 84,          // C6 ≈ 1046 Hz
  frameFloor = 0.22,     // below this a frame carries no note
  onsetThresh = 0.45,    // an onset peak this strong re-articulates the note
  minDur = 0.07,
  minConfidence = 0.34,  // room noise / breath peaks sit around 0.25, a hummed note above 0.5
  trim = 0.16,           // share of a note dropped at each end as attack/release
  subOctaveRatio = 0.55, // lower-octave bin this strong turns a harmonic reading back down
  tuningCompensation = true,
  smoothRadius = SMOOTH_RADIUS,
  splitSemis = SPLIT_SEMIS,
  splitFrames = SPLIT_FRAMES,
  octaveWindow = OCTAVE_WINDOW,
  octaveRunMax = OCTAVE_RUN_MAX,
  minNote = MIN_NOTE_SECONDS,
  glideMax = GLIDE_MAX_SECONDS,
  repeatOnset = REPEAT_ONSET
} = {}) {
  const frames = output.frames || [];
  const onsets = output.onsets || [];
  const contours = output.contours || [];
  const n = frames.length;
  if (!n) return { notes: [], frames: [], frameCount: 0, tuningCents: 0, octaveFixes: 0, onsetThresh };
  const lo = Math.max(0, Math.min(87, minMidi - MIDI_OFFSET));
  const hi = Math.max(lo, Math.min(87, maxMidi - MIDI_OFFSET));

  /* 1. Continuous pitch: the strongest bin plus the contour's fine offset. */
  const act = new Float32Array(n);
  const cont = new Float64Array(n).fill(NaN);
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
    const pitch = bin + MIDI_OFFSET;
    cont[i] = pitch + contourPitch(contours[i], pitch).cents / 100;
  }

  /* 2. Octave slips: a brief ±12/±24-semitone reading against the local median. */
  const octaveFixes = suppressOctaveJumps(cont, act, {
    frameFloor, radius: octaveWindow, runMax: octaveRunMax
  });

  /* 3. Global tuning, then the continuous track is centred on the singer's key. */
  const tuningCents = tuningCompensation ? estimateTuningCents(trackFrames(cont, act)) : 0;
  if (tuningCents) {
    for (let i = 0; i < n; i++) if (cont[i] === cont[i]) cont[i] -= tuningCents / 100;
  }

  /* 4. Median smoothing of the continuous track (edge-preserving). */
  const smooth = smoothTrack(cont, smoothRadius);

  /* 5. Segment: a sustained departure starts a note (hysteresis) + onsets. */
  let notes = segmentTrack(smooth, act, onsets, {
    n, frameFloor, onsetThresh, minDur, minConfidence, trim, splitSemis, splitFrames
  });
  notes = mergeSamePitch(notes, { repeatOnset, minNote });
  notes = absorbSlurs(notes, { minNote, repeatOnset });
  notes = absorbGlides(notes, { maxDur: glideMax, minNote, repeatOnset });
  notes = mergeSamePitch(notes, { repeatOnset, minNote });
  closeLegatoGaps(notes);

  // Frame track for callers that want the analysed line (already in tune).
  const track = [];
  for (let f = 0; f < n; f++) {
    if (!(smooth[f] === smooth[f]) || act[f] < frameFloor) {
      track.push({ t: bpFrameTime(f), voiced: false, midi: 0, clarity: 0, rms: 0 });
      continue;
    }
    track.push({
      t: bpFrameTime(f),
      voiced: true,
      midi: smooth[f],
      clarity: Math.min(1, act[f]),
      rms: Math.min(1, act[f])
    });
  }

  return {
    notes,
    frames: track,
    frameCount: n,
    onsetThresh,
    tuningCents: +tuningCents.toFixed(1),
    octaveFixes
  };
}

/** Frames of the continuous track, shaped like the YIN track the tuning estimator reads. */
function trackFrames(cont, act) {
  const out = [];
  for (let i = 0; i < cont.length; i++) {
    if (!(cont[i] === cont[i])) continue;
    out.push({ voiced: true, midi: cont[i], clarity: Math.min(1, act[i]), rms: Math.min(1, act[i]) });
  }
  return out;
}

/**
 * Remove brief octave slips. A frame whose pitch sits a near-exact ±12/±24
 * semitones from the median of its neighbourhood is a harmonic reading; a run
 * of such frames shorter than `runMax` is repaired by ramping through the
 * surrounding pitch. Longer runs are kept: a real octave leap also moves the
 * median after a moment, and the run length tells the two apart.
 * @returns {number} repaired frame count
 */
export function suppressOctaveJumps(cont, act, { frameFloor = 0.22, radius = OCTAVE_WINDOW, runMax = OCTAVE_RUN_MAX } = {}) {
  const voiced = [];
  for (let i = 0; i < cont.length; i++) {
    if (cont[i] === cont[i] && (!act || act[i] >= frameFloor)) voiced.push(i);
  }
  const m = voiced.length;
  if (m < 3) return 0;
  const ref = new Map();
  for (let k = 0; k < m; k++) {
    const window = [];
    for (let j = Math.max(0, k - radius); j <= Math.min(m - 1, k + radius); j++) window.push(cont[voiced[j]]);
    ref.set(voiced[k], medianOf(window));
  }
  const jump = new Uint8Array(m);
  for (let k = 0; k < m; k++) {
    const i = voiced[k];
    const delta = cont[i] - ref.get(i);
    if (Math.abs(delta) < 9) continue;          // less than an octave away: melodic movement
    const octave = Math.round(delta / 12) * 12;
    if (octave !== 0 && Math.abs(delta - octave) <= 4) jump[k] = 1;
  }
  let fixes = 0;
  for (let k = 0; k < m;) {
    if (!jump[k]) { k += 1; continue; }
    let e = k;
    while (e + 1 < m && jump[e + 1]) e += 1;
    const len = e - k + 1;
    if (len <= runMax) {
      const before = k > 0 ? cont[voiced[k - 1]] : NaN;
      const after = e + 1 < m ? cont[voiced[e + 1]] : NaN;
      for (let j = k; j <= e; j++) {
        const i = voiced[j];
        if (before === before && after === after) {
          cont[i] = before + (after - before) * ((j - k + 1) / (len + 1));
        } else {
          cont[i] = before === before ? before : after;
        }
        fixes += 1;
      }
    }
    k = e + 1;
  }
  return fixes;
}

/** Median filter over the continuous track; unvoiced frames stay unvoiced. */
export function smoothTrack(cont, radius = SMOOTH_RADIUS) {
  const n = cont.length;
  const out = new Float64Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    if (!(cont[i] === cont[i])) continue;
    const window = [];
    for (let j = Math.max(0, i - radius); j <= Math.min(n - 1, i + radius); j++) {
      if (cont[j] === cont[j]) window.push(cont[j]);
    }
    out[i] = medianOf(window);
  }
  return out;
}

/**
 * Split the smoothed track into note regions: a new note starts only when the
 * pitch has left the current note's running median by more than `splitSemis`
 * and stayed there for `splitFrames` frames (so a vibrato or a bin flicker
 * never splits, while a quick whole-tone move does). Onsets inside a region
 * split a repeated note of the same pitch ("따-따").
 */
function segmentTrack(smooth, act, onsets, {
  n, frameFloor, onsetThresh, minDur, minConfidence, trim, splitSemis, splitFrames
}) {
  const segs = [];
  let i = 0;
  while (i < n) {
    if (!(smooth[i] === smooth[i]) || act[i] < frameFloor) { i += 1; continue; }
    const runStart = i;
    const values = [];
    let runMedian = smooth[i];
    let over = 0;
    let overStart = -1;
    let j = i;
    let split = -1;
    while (j < n && smooth[j] === smooth[j] && act[j] >= frameFloor) {
      if (Math.abs(smooth[j] - runMedian) > splitSemis) {
        if (over === 0) overStart = j;
        over += 1;
        if (over >= splitFrames) { split = overStart; break; }
      } else {
        over = 0;
        overStart = -1;
        values.push(smooth[j]);
        runMedian = medianOf(values);
      }
      j += 1;
    }
    const runEnd = split >= 0 ? split - 1 : j - 1;
    if (runEnd >= runStart) {
      const noteMidi = Math.round(medianOf(smooth.slice(runStart, runEnd + 1)));
      const onsetCol = noteMidi - MIDI_OFFSET;
      const splits = [];
      for (let k = runStart + 4; k <= runEnd - 4; k++) {
        const o = (onsets[k] && onsets[k][onsetCol]) || 0;
        const oPrev = (onsets[k - 1] && onsets[k - 1][onsetCol]) || 0;
        const oNext = (onsets[k + 1] && onsets[k + 1][onsetCol]) || 0;
        if (o >= onsetThresh && o >= oPrev && o >= oNext) splits.push(k);
      }
      const bounds = [runStart, ...splits, runEnd + 1];
      for (let s = 0; s < bounds.length - 1; s++) {
        const segStart = bounds[s];
        const segEnd = bounds[s + 1] - 1;
        if (segEnd < segStart) continue;

        // Where the note really starts: the onset peak of a sung attack just
        // before/at the first segment, otherwise the frame where this pitch took
        // over from the previous one (a legato change has no onset).
        let startFrame = segStart;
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
          if (!(smooth[f] === smooth[f])) continue;
          vals.push(smooth[f]);
          weights.push(Math.max(1e-4, act[f] * act[f]));
        }
        const midiFloat = vals.length ? weightedMedian(vals, weights) : noteMidi;
        let clarity = 0;
        let count = 0;
        for (let f = segStart; f <= segEnd; f++) { clarity += act[f]; count += 1; }
        const confidence = count ? clarity / count : 0;
        if (confidence < minConfidence) continue;

        segs.push({
          start: +startTime.toFixed(4),
          dur: +dur.toFixed(4),
          midiFloat,
          confidence,
          frameStart: segStart,
          frameEnd: segEnd,
          onset: s > 0,
          onsetStrength: s > 0 ? +(((onsets[segStart] && onsets[segStart][onsetCol]) || 0).toFixed(2)) : 0
        });
      }
    }
    i = split >= 0 ? split : j + 1;
  }
  return segs;
}

/**
 * Adjacent segments of the same pitch are one note unless the second begins on
 * a strong onset on a real note length (a sung "따-따").
 */
export function mergeSamePitch(notes, { repeatOnset = REPEAT_ONSET, minNote = MIN_NOTE_SECONDS } = {}) {
  const out = notes.map((note) => ({ ...note }));
  for (let s = 0; s < out.length - 1; s++) {
    const a = out[s];
    const b = out[s + 1];
    if (Math.round(a.midiFloat) !== Math.round(b.midiFloat)) continue;
    if (b.onset && b.onsetStrength >= repeatOnset && a.dur >= minNote && b.dur >= minNote) continue;
    if (b.start - (a.start + a.dur) > BP_FRAME_SECONDS * 2) continue;
    const total = a.dur + b.dur;
    a.midiFloat = (a.midiFloat * a.dur + b.midiFloat * b.dur) / total;
    a.confidence = Math.max(a.confidence, b.confidence);
    a.dur = +(b.start + b.dur - a.start).toFixed(4);
    a.frameEnd = b.frameEnd;
    if (b.onsetStrength > (a.onsetStrength || 0)) a.onsetStrength = b.onsetStrength;
    out.splice(s + 1, 1);
    s -= 1;
  }
  return out;
}

/**
 * Very short fragments are slurs, not notes: absorb one into a neighbouring
 * note it slides into (only when the two actually touch — never across a rest).
 */
export function absorbSlurs(notes, { minNote = MIN_NOTE_SECONDS, repeatOnset = REPEAT_ONSET } = {}) {
  const out = notes.map((note) => ({ ...note }));
  for (let changed = true; changed;) {
    changed = false;
    for (let s = 0; s < out.length; s++) {
      const note = out[s];
      if (note.dur >= minNote) continue;
      // A note that began on a clear onset is a sung attack, not a slur.
      if (note.onset && note.onsetStrength >= repeatOnset) continue;
      const prev = s > 0 ? out[s - 1] : null;
      const next = s + 1 < out.length ? out[s + 1] : null;
      const gapPrev = prev ? note.start - (prev.start + prev.dur) : Infinity;
      const gapNext = next ? next.start - (note.start + note.dur) : Infinity;
      const touches = (gap) => gap <= 0.12;
      let target = -1;
      if (prev && next && touches(gapPrev) && touches(gapNext)) {
        const sameNeighbours = Math.abs(prev.midiFloat - next.midiFloat) < 0.6;
        const near = Math.min(Math.abs(prev.midiFloat - note.midiFloat), Math.abs(next.midiFloat - note.midiFloat)) < 1.05;
        if (sameNeighbours || near) {
          target = Math.abs(prev.midiFloat - note.midiFloat) <= Math.abs(next.midiFloat - note.midiFloat) ? s - 1 : s + 1;
        }
      } else if (prev && touches(gapPrev) && Math.abs(prev.midiFloat - note.midiFloat) < 1.05) {
        target = s - 1;
      } else if (next && touches(gapNext) && Math.abs(next.midiFloat - note.midiFloat) < 1.05) {
        target = s + 1;
      }
      if (target < 0) continue;
      const host = out[target];
      const lo = Math.min(host.start, note.start);
      const hi = Math.max(host.start + host.dur, note.start + note.dur);
      host.midiFloat = (host.midiFloat * host.dur + note.midiFloat * note.dur) / (host.dur + note.dur);
      host.dur = +(hi - lo).toFixed(4);
      host.start = lo;
      host.frameStart = Math.min(host.frameStart, note.frameStart);
      host.frameEnd = Math.max(host.frameEnd, note.frameEnd);
      out.splice(s, 1);
      changed = true;
      break;
    }
  }
  return out;
}

/**
 * A hummed melody slides from one note to the next, and the model reports the
 * pitch in between: moving F3 → G3 it can show a short F#3. Such a note sits
 * *between* two touching neighbours, lasts only a slide (a fraction of a beat)
 * and carries no attack of its own — its time is shared by the two notes it
 * connects, so the move stays F3 → G3 instead of F3 → F#3 → G3.
 */
export function absorbGlides(notes, {
  maxDur = GLIDE_MAX_SECONDS, minNote = MIN_NOTE_SECONDS, repeatOnset = REPEAT_ONSET
} = {}) {
  const out = notes.map((note) => ({ ...note }));
  const touches = (gap) => gap <= 0.12;
  for (let s = 1; s < out.length - 1; s++) {
    const note = out[s];
    if (note.dur > maxDur) continue;
    if (note.dur >= minNote && note.onset && note.onsetStrength >= repeatOnset) continue;
    const prev = out[s - 1];
    const next = out[s + 1];
    if (!touches(note.start - (prev.start + prev.dur))) continue;
    if (!touches(next.start - (note.start + note.dur))) continue;
    const a = prev.midiFloat;
    const b = next.midiFloat;
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    // The fragment must lie between the two notes, one step from each (the
    // singer's slide), and the move itself must be small: a leap is a melody
    // with a real passing note, not a slide.
    if (!(note.midiFloat > lo + 0.25 && note.midiFloat < hi - 0.25)) continue;
    if (hi - lo > 2.5) continue;
    if (Math.abs(note.midiFloat - a) > 1.4 || Math.abs(note.midiFloat - b) > 1.4) continue;
    const mid = note.start + note.dur / 2;
    const nextEnd = next.start + next.dur;
    if (mid <= prev.start || nextEnd <= mid) continue;
    prev.dur = +(mid - prev.start).toFixed(4);
    prev.frameEnd = Math.max(prev.frameEnd, note.frameStart);
    next.start = +mid.toFixed(4);
    next.dur = +(nextEnd - mid).toFixed(4);
    next.frameStart = Math.min(next.frameStart, note.frameEnd);
    out.splice(s, 1);
    s -= 1;
  }
  return out;
}

/**
 * A hummed melody is legato: when the model lets go of a note a beat early,
 * extend it up to the next note's start so durations land on the grid a singer
 * actually kept. A repeated note of the same pitch keeps its tiny articulation
 * gap — that gap is what makes it two notes.
 */
function closeLegatoGaps(notes) {
  for (let s = 0; s < notes.length - 1; s++) {
    const end = notes[s].start + notes[s].dur;
    const gap = notes[s + 1].start - end;
    const samePitch = Math.round(notes[s].midiFloat) === Math.round(notes[s + 1].midiFloat);
    if (gap > 0 && gap <= 0.13 && !samePitch) {
      notes[s].dur = +(notes[s + 1].start - notes[s].start).toFixed(4);
    }
  }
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
  // The decoder already removes octave slips and the global tuning offset while
  // it builds the continuous line, so midiFloat arrives in tune.
  const decoded = decodeBasicPitch(output, { minDur, tuningCompensation, ...decodeOpts });
  if (!decoded.notes.length) {
    return { notes: [], key: estimateKey([]), tuningCents: 0, frames: decoded.frameCount, engine: 'basic-pitch', octaveFixes: decoded.octaveFixes || 0 };
  }
  const tuningCents = decoded.tuningCents || 0;
  const notes = decoded.notes.map((seg) => {
    const corrected = seg.midiFloat;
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
    octaveFixes: decoded.octaveFixes || 0,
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
  runtime: injected = null,
  ...opts
} = {}) {
  let runtime;
  try {
    runtime = injected || await loadBasicPitchRuntime((state) => onStatus(state.stage, state.progress));
  } catch (err) {
    const fallback = analyzeHum(input, { minDur, ...opts });
    return { ...fallback, engine: 'yin', fallback: true, fallbackReason: (err && err.message) || String(err) };
  }
  try {
    const decodeOpts = {
      minDur,
      tuningCompensation: opts.tuningCompensation,
      onProgress: (fraction) => onStatus('analyzing', fraction),
      decode: opts.decode
    };
    const transcribe = (samples, report) => runtime.transcribe(samples, report);
    onStatus('analyzing', 0);
    let result = await notesFromBasicPitch(input, transcribe, decodeOpts);
    if (!result.notes.length && runtime.backend === 'webgl') {
      // A software WebGL stack (GPU disabled, blocklisted driver) can run the
      // graph model to activations too quiet to score and lose a take the model
      // actually heard. The CPU backend reads the same audio correctly, so give
      // it one chance before falling back to YIN, and keep using it afterwards.
      try {
        if (await runtime.tf.setBackend('cpu') !== false) {
          await runtime.tf.ready();
          runtime.backend = 'cpu';
          onStatus('analyzing', 0);
          const retried = await notesFromBasicPitch(input, transcribe, decodeOpts);
          if (retried.notes.length) result = retried;
        }
      } catch (err) {
        /* keep the first result and go on to the YIN fallback */
      }
    }
    if (!result.notes.length) {
      const fallback = analyzeHum(input, { minDur, ...opts });
      return fallback.notes.length
        ? { ...fallback, engine: 'yin', fallback: true, fallbackReason: 'AI 모델이 멜로디를 찾지 못했습니다', aiFrames: result.frames }
        : { ...result, octaveFixes: result.octaveFixes || 0, gate: null, onset: 0 };
    }
    return { ...result, octaveFixes: result.octaveFixes || 0, gate: null, onset: result.notes[0].start, backend: runtime.backend };
  } catch (err) {
    const fallback = analyzeHum(input, { minDur, ...opts });
    return { ...fallback, engine: 'yin', fallback: true, fallbackReason: (err && err.message) || String(err) };
  }
}
