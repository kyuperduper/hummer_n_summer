/* HumScore — web audio synth playback */
import { ticksToSeconds } from './quantize.js';
import { absMidiOf } from './notation.js';
import { measureTicks } from './theory.js';

export const TONES = {
  piano: { label: '피아노', harmonics: [[1, 0.62], [2, 0.26], [3, 0.12], [4, 0.06]], decay: 2.6, attack: 0.006 },
  electric: { label: '일렉트릭', harmonics: [[1, 0.55], [2, 0.18], [3, 0.05]], decay: 1.5, attack: 0.012, tremolo: 5.2 }
};

export class ScorePlayer {
  constructor() {
    this.ctx = null;
    this.master = null;
    this.nodes = [];
    this.timers = [];
    this.raf = 0;
    this.playing = false;
    this.audioSource = null;
    this.tone = 'piano';
    this.onNote = null;
    this.onEnd = null;
    this.startTime = 0;
    this.events = [];
  }

  ensureContext() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AudioCtx();
      const comp = this.ctx.createDynamicsCompressor();
      comp.threshold.value = -18;
      comp.ratio.value = 3;
      this.master = this.ctx.createGain();
      this.master.gain.value = 0.55;
      this.master.connect(comp);
      comp.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') this.ctx.resume();
    return this.ctx;
  }

  noteFrequency(midi) {
    return 440 * Math.pow(2, (midi - 69) / 12);
  }

  voice(midi, when, duration, velocity = 0.8, tone = this.tone, destination = this.master) {
    const ctx = this.ctx;
    const spec = TONES[tone] || TONES.piano;
    const freq = this.noteFrequency(midi);
    const gain = ctx.createGain();
    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(Math.min(12000, 2600 + freq * 4), when);
    filter.Q.value = 0.4;
    const peak = 0.16 * velocity;
    gain.gain.setValueAtTime(0.0001, when);
    gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), when + spec.attack);
    gain.gain.exponentialRampToValueAtTime(Math.max(0.0001, peak * 0.28), when + Math.min(duration * 0.45, 0.5));
    gain.gain.exponentialRampToValueAtTime(0.0001, when + duration + 0.35);
    gain.connect(filter);
    filter.connect(destination);

    const oscillators = [];
    spec.harmonics.forEach(([mult, amp]) => {
      const osc = ctx.createOscillator();
      osc.type = mult === 1 ? 'triangle' : 'sine';
      osc.frequency.value = freq * mult;
      const g = ctx.createGain();
      g.gain.value = amp;
      osc.connect(g);
      g.connect(gain);
      osc.start(when);
      osc.stop(when + duration + 0.4);
      oscillators.push(osc);
    });
    // gentle piano "hammer" transient
    const noiseDur = 0.03;
    if (tone === 'piano') {
      const buffer = ctx.createBuffer(1, Math.ceil(ctx.sampleRate * noiseDur), ctx.sampleRate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < data.length; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / data.length) * 0.5;
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      const ng = ctx.createGain();
      ng.gain.value = 0.03 * velocity;
      src.connect(ng);
      ng.connect(gain);
      src.start(when);
      this.nodes.push(src);
    }
    this.nodes.push(...oscillators, gain, filter);
    return { gain, oscillators, filter };
  }

  click(when, accent = false) {
    const ctx = this.ctx;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'square';
    osc.frequency.value = accent ? 1760 : 1244;
    gain.gain.setValueAtTime(0.0001, when);
    gain.gain.exponentialRampToValueAtTime(accent ? 0.09 : 0.05, when + 0.002);
    gain.gain.exponentialRampToValueAtTime(0.0001, when + 0.05);
    osc.connect(gain);
    gain.connect(this.master);
    osc.start(when);
    osc.stop(when + 0.06);
    this.nodes.push(osc, gain);
  }

  timeline(project, speed = 1) {
    const events = [];
    let tick = 0;
    for (const note of project.notes) {
      if (!note.rest) {
        events.push({
          id: note.id,
          midi: absMidiOf(project, note),
          start: ticksToSeconds(tick, project.bpm) / speed,
          dur: Math.max(0.08, ticksToSeconds(note.dur, project.bpm) / speed),
          tick
        });
      }
      tick += note.dur;
    }
    const total = ticksToSeconds(tick, project.bpm) / speed;
    return { events, total, totalTicks: tick };
  }

  play(project, {
    fromIndex = 0, speed = 1, metronome = true, tone = this.tone,
    audioBuffer = null, audioMode = 'score', onNote = null, onEnd = null, startAtTick = null
  } = {}) {
    this.stop();
    const ctx = this.ensureContext();
    this.tone = tone;
    this.onNote = onNote;
    this.onEnd = onEnd;

    let fromTick = startAtTick;
    if (fromTick == null) {
      fromTick = 0;
      let t = 0;
      for (const n of project.notes) {
        if (n.id === (project.notes[fromIndex] || {}).id) { fromTick = t; break; }
        t += n.dur;
      }
    }

    const { events, total } = this.timeline(project, speed);
    const barTicks = measureTicks(project.timeSig);
    const beatTicks = 192 / (Number(String(project.timeSig).split('/')[1]) || 4);
    const offsetSec = ticksToSeconds(fromTick, project.bpm) / speed;
    const startAt = ctx.currentTime + 0.18;
    this.startTime = startAt - offsetSec;
    this.total = total;
    this.playing = true;

    const playScore = audioMode !== 'original';
    const playOriginal = audioMode !== 'score' && audioBuffer;

    for (const ev of events) {
      if (ev.tick < fromTick - 0.5) continue;
      const when = this.startTime + ev.start;
      if (playScore) this.voice(ev.midi, when, ev.dur, 0.85, tone);
    }

    if (metronome) {
      const totalTicks = project.notes.reduce((a, n) => a + n.dur, 0);
      const pickup = Math.max(0, Math.min(barTicks - 1, Math.round(project.startOffset || 0)));
      const isDownbeat = (tick) => {
        const rel = tick - pickup;
        return ((rel % barTicks) + barTicks) % barTicks === 0;
      };
      for (let tick = Math.floor(fromTick / beatTicks) * beatTicks; tick < totalTicks; tick += beatTicks) {
        const when = this.startTime + ticksToSeconds(tick, project.bpm) / speed;
        if (when >= ctx.currentTime - 0.05) this.click(when, isDownbeat(tick));
      }
    }

    if (playOriginal) {
      const src = ctx.createBufferSource();
      src.buffer = audioBuffer;
      const gain = ctx.createGain();
      gain.gain.value = audioMode === 'together' ? 0.55 : 0.9;
      src.connect(gain);
      gain.connect(this.master);
      src.start(startAt, offsetSec);
      this.audioSource = src;
      this.nodes.push(src, gain);
    }

    const highlight = events.filter(ev => ev.tick >= fromTick - 0.5).map(ev => ({ ...ev, when: this.startTime + ev.start }));
    let idx = 0;
    const frame = () => {
      if (!this.playing) return;
      const now = ctx.currentTime;
      let current = null;
      for (const ev of highlight) {
        if (ev.when <= now + 0.02 && ev.when + ev.dur > now - 0.01) current = ev;
        if (ev.when > now + 0.06) break;
      }
      if (this.onNote) this.onNote(current, highlight, now - this.startTime);
      if (now - this.startTime > total + 0.4) {
        this.finish();
        return;
      }
      this.raf = requestAnimationFrame(frame);
    };
    this.raf = requestAnimationFrame(frame);
    return { total, fromTick };
  }

  finish() {
    if (!this.playing) return;
    this.playing = false;
    cancelAnimationFrame(this.raf);
    if (this.onEnd) this.onEnd();
  }

  stop() {
    this.playing = false;
    cancelAnimationFrame(this.raf);
    const ctx = this.ctx;
    if (ctx) {
      const now = ctx.currentTime;
      for (const node of this.nodes) {
        try { if (node.gain) node.gain.gain.cancelScheduledValues(now); } catch (e) { /* ignore */ }
        try { node.stop(now + 0.02); } catch (e) { /* ignore */ }
      }
    }
    this.nodes = [];
    if (this.audioSource) {
      try { this.audioSource.stop(); } catch (e) { /* ignore */ }
      this.audioSource = null;
    }
    this.timers.forEach(clearTimeout);
    this.timers = [];
  }

  /** Short audition tone for edits. */
  audition(midi, { tone = this.tone, duration = 0.5 } = {}) {
    this.ensureContext();
    const ctx = this.ctx;
    this.voice(midi, ctx.currentTime + 0.01, duration, 0.9, tone);
    // voices clean themselves up; trim old nodes occasionally
    if (this.nodes.length > 400) this.nodes = this.nodes.slice(-200);
  }

  /**
   * Sound the key's tonic as a reference pitch to hum against: one soft piano
   * tone held a little over a second, independent of the score playback state.
   */
  reference(midi, { tone = 'piano', duration = 1.2 } = {}) {
    this.ensureContext();
    const ctx = this.ctx;
    const when = ctx.currentTime + 0.01;
    const voice = this.voice(midi, when, duration, 0.9, tone);
    if (this.nodes.length > 400) this.nodes = this.nodes.slice(-200);
    return voice;
  }
}
