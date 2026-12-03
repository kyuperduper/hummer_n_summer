/* HumScore — microphone recording, metronome, live pitch monitor */
import { yin, hzToMidi, midiToHz, HUM_PITCH_RANGE } from './pitch.js';
import { measureTicks } from './theory.js';

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

export class Recorder {
  constructor() {
    this.ctx = null;
    this.stream = null;
    this.mediaRecorder = null;
    this.chunks = [];
    this.analyser = null;
    this.source = null;
    this.micGain = null;
    this.timer = 0;
    this.pitchTimer = 0;
    this.metronomeNodes = [];
    this.recording = false;
    this.startedAt = 0;
    this.recordStartAt = 0;
    this.onLevel = null;
    this.onPitch = null;
    this.onCount = null;
    this.onTick = null;
  }

  ensureContext() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === 'suspended') this.ctx.resume();
    return this.ctx;
  }

  async requestMic() {
    if (this.stream) return this.stream;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('이 브라우저에서는 마이크를 사용할 수 없습니다');
    }
    // Music-friendly capture: browser "voice call" processing (echo cancel,
    // noise suppression, auto gain) bends the pitch and level of a hum, so it
    // is switched off first; `advanced` repeats the request for Safari, which
    // ignores basic constraints on iOS.
    const strict = {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      channelCount: 1,
      advanced: [
        { echoCancellation: false },
        { noiseSuppression: false },
        { autoGainControl: false }
      ]
    };
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: strict, video: false });
    } catch (err) {
      if (err && (err.name === 'OverconstrainedError' || err.name === 'NotSupportedError' || err.name === 'TypeError')) {
        this.stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      } else {
        throw err;
      }
    }
    return this.stream;
  }

  click(when, accent = false) {
    const ctx = this.ctx;
    if (!ctx || !this.metroBus) return;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = accent ? 1600 : 1050;
    gain.gain.setValueAtTime(0.0001, when);
    gain.gain.exponentialRampToValueAtTime(accent ? 0.16 : 0.09, when + 0.002);
    gain.gain.exponentialRampToValueAtTime(0.0001, when + 0.06);
    osc.connect(gain);
    gain.connect(this.metroBus);
    osc.start(when);
    osc.stop(when + 0.08);
    this.metronomeNodes.push(osc, gain);
  }

  stopMetronome() {
    const ctx = this.ctx;
    if (this.metroBus && ctx) {
      try {
        this.metroBus.gain.cancelScheduledValues(ctx.currentTime);
        this.metroBus.gain.setValueAtTime(0, ctx.currentTime);
      } catch (e) { /* ignore */ }
      try { this.metroBus.disconnect(); } catch (e) { /* ignore */ }
      this.metroBus = null;
    }
    for (const node of this.metronomeNodes) {
      try { if (ctx) node.stop(ctx.currentTime); } catch (e) { /* already stopped */ }
      try { node.disconnect(); } catch (e) { /* ignore */ }
    }
    this.metronomeNodes = [];
  }

  /**
   * Start recording after a count-in.
   * @param {object} opts {bpm, timeSig, countIn (bars), metronome}
   */
  async start({ bpm = 96, timeSig = '4/4', countIn = 1, metronome = true } = {}) {
    const ctx = this.ensureContext();
    await this.requestMic();
    await ctx.resume();

    this.source = ctx.createMediaStreamSource(this.stream);
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.analyser.smoothingTimeConstant = 0.1;
    this.micGain = ctx.createGain();
    this.micGain.gain.value = 1;
    this.source.connect(this.analyser);
    this.analyser.connect(this.micGain);
    // analyser stays silent: connect through a zero gain so the mic is not echoed
    const muted = ctx.createGain();
    muted.gain.value = 0;
    this.micGain.connect(muted);
    muted.connect(ctx.destination);

    const beatSec = 60 / bpm * (4 / (Number(String(timeSig).split('/')[1]) || 4));
    const barSec = beatSec * (Number(String(timeSig).split('/')[0]) || 4);
    const countSec = barSec * Math.max(0, countIn);
    const now = ctx.currentTime + 0.15;

    // Metronome: count-in plus a long window of recording clicks (cancelled on stop).
    this.stopMetronome();
    if (metronome) {
      this.metroBus = ctx.createGain();
      this.metroBus.gain.value = 1;
      this.metroBus.connect(ctx.destination);
      const beatTicks = 192 / (Number(String(timeSig).split('/')[1]) || 4);
      const barTicks = measureTicks(timeSig);
      const beatsPerBar = barTicks / beatTicks;
      const maxBeats = Math.ceil((countSec + 120) / beatSec);
      for (let i = 0; i < maxBeats; i++) {
        const when = now + i * beatSec;
        this.click(when, i % beatsPerBar === 0);
      }
    }

    // count-in callbacks
    const countBeats = countIn * (Number(String(timeSig).split('/')[0]) || 4);
    for (let i = 0; i < countBeats; i++) {
      const t = setTimeout(() => {
        if (this.onCount) this.onCount(countBeats - i, countBeats);
      }, Math.max(0, (now - ctx.currentTime + i * beatSec) * 1000));
      this.timer = this.timer || [];
      (this.countTimers || (this.countTimers = [])).push(t);
    }

    // start the recorder exactly on the downbeat after the count-in
    this.recordStartAt = now + countSec;
    const delay = Math.max(0, (this.recordStartAt - ctx.currentTime) * 1000);
    const startTimer = setTimeout(() => {
      this.beginCapture();
      if (this.onCount) this.onCount(0, countBeats);
    }, delay);
    (this.countTimers || (this.countTimers = [])).push(startTimer);

    this.recording = true;
    this.startedAt = this.recordStartAt;
    this.monitorPitch();
    return { beatSec, barSec, countSec };
  }

  beginCapture() {
    if (!this.stream || this.mediaRecorder) return;
    this.chunks = [];
    let options = {};
    if (window.MediaRecorder) {
      const types = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'];
      const supported = types.find(t => MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(t));
      if (supported) options = { mimeType: supported };
    }
    this.mediaRecorder = new MediaRecorder(this.stream, options);
    this.mediaRecorder.ondataavailable = (e) => { if (e.data && e.data.size) this.chunks.push(e.data); };
    this.mediaRecorder.start(200);
    this.captureStartedAt = performance.now();
  }

  monitorPitch() {
    if (!this.analyser) return;
    const buf = new Float32Array(this.analyser.fftSize);
    const loop = () => {
      if (!this.recording) return;
      this.analyser.getFloatTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      const rms = Math.sqrt(sum / buf.length);
      if (this.onLevel) this.onLevel(Math.min(1, rms * 6));
      if (rms > 0.012) {
        const res = yin(buf, this.ctx.sampleRate, { minFreq: HUM_PITCH_RANGE.minFreq, maxFreq: HUM_PITCH_RANGE.maxFreq });
        if (res.freq > 0 && res.clarity > 0.6) {
          const midi = hzToMidi(res.freq);
          const rounded = Math.round(midi);
          const cents = Math.round((midi - rounded) * 100);
          if (this.onPitch) this.onPitch({
            name: NOTE_NAMES[((rounded % 12) + 12) % 12] + (Math.floor(rounded / 12) - 1),
            midi: rounded,
            cents,
            freq: res.freq
          });
        } else if (this.onPitch) this.onPitch(null);
      } else if (this.onPitch) this.onPitch(null);
      this.pitchTimer = setTimeout(loop, 80);
    };
    loop();
  }

  /** Stop recording and return the captured audio. */
  async stop() {
    this.recording = false;
    clearTimeout(this.pitchTimer);
    this.stopMetronome();
    if (this.countTimers) { this.countTimers.forEach(clearTimeout); this.countTimers = []; }
    if (this.onCount) this.onCount(0, 0);
    const blob = await new Promise((resolve) => {
      if (!this.mediaRecorder || this.mediaRecorder.state === 'inactive') return resolve(null);
      this.mediaRecorder.onstop = () => {
        resolve(new Blob(this.chunks, { type: this.mediaRecorder.mimeType || 'audio/webm' }));
      };
      try { this.mediaRecorder.stop(); } catch (e) { resolve(null); }
    });
    this.mediaRecorder = null;
    const recordingSec = this.captureStartedAt ? (performance.now() - this.captureStartedAt) / 1000 : 0;
    try { this.source && this.source.disconnect(); } catch (e) { /* ignore */ }
    try { this.analyser && this.analyser.disconnect(); } catch (e) { /* ignore */ }
    this.source = null;
    this.analyser = null;
    let buffer = null;
    if (blob && blob.size) {
      try { buffer = await this.decode(blob); } catch (e) { buffer = null; }
    }
    return { blob, buffer, duration: buffer ? buffer.duration : recordingSec };
  }

  async decode(blobOrArrayBuffer) {
    const ctx = this.ensureContext();
    const data = blobOrArrayBuffer instanceof Blob ? await blobOrArrayBuffer.arrayBuffer() : blobOrArrayBuffer;
    return await new Promise((resolve, reject) => {
      ctx.decodeAudioData(data.slice(0), resolve, reject);
    });
  }

  release() {
    this.recording = false;
    this.stopMetronome();
    if (this.stream) this.stream.getTracks().forEach(t => t.stop());
    this.stream = null;
    this.stop();
  }
}
