/* HumScore — SVG staff notation renderer
 * Self-contained engraver: clef, key signatures, time signatures, noteheads,
 * rests, beams, ties, accidentals, lyrics and beginner labels.
 * Musical glyph outlines come from Bravura (SIL OFL) in glyphs.js.
 */
import {
  spell, fifthsFor, keySignatureGlyphs, noteLabel,
  measureTicks, DURATIONS, RESTS
} from './theory.js';
import { exactValues } from './quantize.js';
import { GLYPHS } from './glyphs.js';

const NS = 'http://www.w3.org/2000/svg';
const FONT = '"Pretendard", "Noto Sans KR", "Apple SD Gothic Neo", "Malgun Gothic", system-ui, sans-serif';

function el(name, attrs = {}, parent = null) {
  const node = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null) continue;
    node.setAttribute(k, String(v));
  }
  if (parent) parent.appendChild(node);
  return node;
}

function elText(text, attrs, parent) {
  const t = el('text', { 'font-family': FONT, ...attrs }, parent);
  t.textContent = text;
  return t;
}

export function absMidiOf(project, note) {
  return project.baseMidi + (note.relSemi || 0) + 12 * (project.octaveShift || 0);
}

export function buildMeasures(notes, timeSig = '4/4', { pickupTicks = 0 } = {}) {
  const bar = measureTicks(timeSig);
  const pickup = pickupTicks > 0 && pickupTicks < bar ? Math.round(pickupTicks) : 0;
  const measures = [];
  let measure = { items: [], start: 0, length: pickup || bar };
  let pos = 0;
  for (const note of notes) {
    const noteStart = pos;
    let dur = note.dur;
    while (dur > 0) {
      if (pos - measure.start >= measure.length - 1e-9) {
        if (measure.items.length) measures.push(measure);
        measure = { items: [], start: measure.start + measure.length, length: bar };
      }
      const take = Math.min(dur, measure.start + measure.length - pos);
      measure.items.push({ note, startInBar: pos - measure.start, dur: take, tieFromPrev: noteStart !== pos });
      pos += take;
      dur -= take;
    }
  }
  if (measure.items.length) measures.push(measure);
  return measures;
}

/* ------------------------------- glyphs ------------------------------- */

export function drawGlyph(parent, name, x, y, space, color = 'currentColor', className = '') {
  const g = GLYPHS[name];
  if (!g) return null;
  const node = el('path', {
    d: g.d,
    transform: `translate(${x.toFixed(3)} ${y.toFixed(3)}) scale(${(space / 250).toFixed(4)})`,
    fill: color,
    class: className || undefined
  }, parent);
  return node;
}

function drawClef(g, x, staffTop, s) {
  drawGlyph(g, 'clef', x, staffTop + 2 * s, s, 'currentColor', 'clef');
}

function drawAccidental(g, kind, x, y, s) {
  const name = kind === 'sharp' ? 'sharp' : kind === 'flat' ? 'flat' : 'natural';
  const w = GLYPHS[name].bbox[2] - GLYPHS[name].bbox[0];
  drawGlyph(g, name, x, y, s, 'currentColor', 'accidental');
  return w * s;
}

function drawRest(g, kind, x, staffTop, s, dots = 0, color = 'currentColor') {
  const grp = el('g', { class: 'rest' }, g);
  const name = kind === 'whole' ? 'restWhole' : kind === 'half' ? 'restHalf'
    : kind === 'eighth' ? 'rest8th' : kind === '16th' ? 'rest16th' : 'restQuarter';
  const w = GLYPHS[name].bbox[2] - GLYPHS[name].bbox[0];
  let y;
  if (kind === 'whole') y = staffTop + s;
  else if (kind === 'half') y = staffTop + 2 * s;
  else y = staffTop + 2 * s + 0.1 * s;
  drawGlyph(grp, name, x - w * s / 2, y, s, color);
  for (let i = 0; i < dots; i++) {
    drawGlyph(grp, 'dot', x + 1.05 * s + i * 0.55 * s, staffTop + 2.5 * s, s, color);
  }
  return grp;
}

function noteHead(parent, name, cx, y, s, color = 'currentColor') {
  const w = GLYPHS[name].bbox[2] - GLYPHS[name].bbox[0];
  drawGlyph(parent, name, cx - w * s / 2, y, s, color);
}

function durationInfo(ticks) {
  const d = DURATIONS.find(x => x.ticks === ticks);
  if (!d) return null;
  return {
    ...d,
    flags: d.type === 'eighth' ? 1 : d.type === '16th' ? 2 : 0,
    open: d.type === 'whole' || d.type === 'half',
    stem: d.type !== 'whole'
  };
}

const SHARP_STEPS = [38, 35, 40, 36, 33, 37, 34];
const FLAT_STEPS = [34, 37, 33, 36, 31, 35, 30];

/* ------------------------------- layout ------------------------------- */

function noteSpacing(item, s, factor = 1) {
  const dur = Math.max(6, item.dur);
  const base = 2.0 * s + 1.0 * s * Math.min(3, Math.log2(dur / 6) / 2.2);
  const lyricW = item.note && item.note.lyric ? item.note.lyric.length * 1.05 * s + 0.9 * s : 0;
  return Math.max(base, lyricW, 2.3 * s) * factor;
}

function measureNaturalWidth(measure, s) {
  let w = 0.9 * s;
  for (const item of measure.items) w += noteSpacing(item, s);
  w += 0.9 * s;
  return w;
}

export function signatureWidth(project, s) {
  const glyphs = keySignatureGlyphs(fifthsFor(project.tonic, project.mode));
  return 3.05 * s + glyphs.length * 1.0 * s + (glyphs.length ? 0.55 * s : 0) + 2.1 * s;
}

export function layoutScore(project, {
  width = 900, space = 9, showLabels = false, labelMode = 'solfege',
  compact = false, justification = true
} = {}) {
  const s = space;
  const bar = measureTicks(project.timeSig);
  const pickupTicks = Math.max(0, Math.min(bar - 1, Math.round(project.startOffset || 0)));
  const measures = buildMeasures(project.notes, project.timeSig, { pickupTicks });
  const fifths = fifthsFor(project.tonic, project.mode);
  const keyGlyphs = keySignatureGlyphs(fifths);
  const leftMargin = 1.6 * s;
  const rightMargin = 1.6 * s;
  const usable = width - leftMargin - rightMargin;
  const sig = signatureWidth(project, s);

  const systems = [];
  let current = [];
  let currentWidth = 0;
  let first = true;

  measures.forEach((measure, index) => {
    const nw = measureNaturalWidth(measure, s);
    const needed = currentWidth + (first ? sig : 0) + nw;
    if (current.length && needed > usable) {
      systems.push({ measures: current, width: currentWidth, firstSig: true });
      current = [];
      currentWidth = 0;
      first = true;
    }
    current.push({ measure, index, natural: nw });
    currentWidth += (first ? sig : 0) + nw;
    first = false;
  });
  if (current.length) systems.push({ measures: current, width: currentWidth, firstSig: true });

  const labelH = showLabels ? 2.4 * s : 1.2 * s;
  const lyricH = compact ? 2.8 * s : 4.0 * s;
  const sysH = 4 * s + labelH + lyricH;
  const topMargin = 2.0 * s;

  systems.forEach((system, si) => {
    system.y = topMargin + si * sysH;
    const notesWidth = system.measures.reduce((a, m) => a + m.natural, 0);
    let factor = 1;
    if (justification && notesWidth > 0) {
      const fill = (usable - sig) / notesWidth;
      const isLast = si === systems.length - 1;
      if (!(isLast && systems.length > 1 && fill > 1.55)) {
        factor = Math.min(1.5, Math.max(1, fill));
      }
    }
    system.scale = factor;
    system.offsetX = leftMargin;
    system.sigWidth = sig;
    system.notesWidth = notesWidth;
    system.trackWidth = sig + notesWidth * factor;
  });

  return {
    systems, width, height: topMargin + systems.length * sysH + 0.9 * s,
    space: s, fifths, keyGlyphs, sysH, topMargin, totalMeasures: measures.length,
    leftMargin, rightMargin, sigWidth: sig, pickupTicks
  };
}

export function renderScore(project, container, opts = {}) {
  const {
    width = 900, space = 9, showLabels = true, labelMode = 'solfege',
    selectedId = null, compact = false, onNoteClick = null, print = false
  } = opts;
  const s = space;
  const layout = layoutScore(project, { width, space, showLabels, labelMode, compact, justification: true });
  const svg = el('svg', {
    class: 'score-svg',
    viewBox: `0 0 ${layout.width} ${layout.height}`,
    width: '100%',
    height: layout.height,
    role: 'img',
    'aria-label': '악보',
    style: `color:${print ? '#111' : 'inherit'}`
  });
  const noteNodes = new Map();
  const ink = 'currentColor';
  const midiLine = (staffTop, step) => staffTop + (38 - step) * (s / 2);

  layout.systems.forEach((system, si) => {
    const y0 = system.y + (showLabels ? 1.9 * s : 0.8 * s);
    const gy = el('g', { class: 'system' }, svg);

    // staff
    const staffLines = [];
    for (let l = 0; l < 5; l++) {
      staffLines.push(el('line', {
        x1: system.offsetX, y1: y0 + l * s,
        x2: layout.width - system.offsetX, y2: y0 + l * s,
        stroke: ink, 'stroke-width': 0.11 * s, opacity: 0.92, class: 'staff-line'
      }, gy));
    }

    let x = system.offsetX;
    // clef
    drawClef(gy, x + 0.35 * s, y0, s);
    x += 3.05 * s;
    // key signature
    const glyphs = layout.keyGlyphs;
    const steps = layout.fifths >= 0 ? SHARP_STEPS : FLAT_STEPS;
    glyphs.forEach((g, i) => {
      const yy = midiLine(y0, steps[i]);
      drawAccidental(gy, g.kind, x + 0.35 * s, yy, s);
      x += 1.0 * s;
    });
    if (glyphs.length) x += 0.55 * s;
    // time signature
    const [num, den] = String(project.timeSig).split('/');
    const numW = (GLYPHS['time' + num]?.bbox[2] || 1.8) - (GLYPHS['time' + num]?.bbox[0] || 0.08);
    const denW = (GLYPHS['time' + den]?.bbox[2] || 1.8) - (GLYPHS['time' + den]?.bbox[0] || 0.08);
    const tsW = Math.max(numW, denW);
    drawGlyph(gy, 'time' + (num[0] || '4'), x + (tsW - numW) * s / 2, y0 + s, s, ink);
    drawGlyph(gy, 'time' + (den[0] || '4'), x + (tsW - denW) * s / 2, y0 + 3 * s, s, ink);
    x += tsW * s + 0.5 * s;
    if (String(num).length > 1 || String(den).length > 1) {
      // rare: 12/8 etc — fall back to text
      elText(String(num), { x: x - tsW * s, y: y0 + 1.9 * s, 'font-size': 1.7 * s, 'text-anchor': 'middle', fill: ink }, gy);
    }

    // measures
    system.measures.forEach((mEntry, mi) => {
      const measure = mEntry.measure;
      const factor = system.scale;
      const measureStartX = x;
      const baseWidths = measure.items.map(item => noteSpacing({ ...item, note: item.note }, s));
      const baseSum = baseWidths.reduce((a, b) => a + b, 0) || 1;
      const targetWidth = mEntry.natural * factor;
      const spread = Math.max(0.7, (targetWidth - 1.1 * s) / baseSum);
      mEntry._debug = { start: measureStartX, target: targetWidth, baseSum, spread, factor };

      // beam groups: consecutive flagged notes within one beat
      const beatTicks = 192 / (Number(String(project.timeSig).split('/')[1]) || 4);
      const groups = [];
      let run = [];
      const flush = () => { if (run.length >= 2) groups.push(run); run = []; };
      measure.items.forEach((item, idx) => {
        const info = durationInfo(item.dur);
        const flagged = !item.note.rest && info && info.flags > 0;
        if (!flagged) { flush(); return; }
        const beat = Math.floor((item.startInBar + 0.001) / beatTicks);
        if (run.length && (run[0].beat !== beat || run.length >= 4)) flush();
        run.push({ item, idx, beat });
      });
      flush();
      const beamed = new Set();
      groups.forEach(gr => gr.forEach(o => beamed.add(o.idx)));

      const stems = [];
      let cursor = x;

      measure.items.forEach((item, idx) => {
        const note = item.note;
        const w = baseWidths[idx] * spread;
        const cx = cursor + w / 2;
        const g2 = el('g', {
          class: 'note-item' + (selectedId === note.id ? ' is-selected' : ''),
          'data-note-id': note.id
        }, gy);
        el('rect', {
          x: cursor, y: y0 - 1.6 * s, width: w, height: 4 * s + 4.4 * s,
          fill: 'transparent', class: 'note-hit'
        }, g2).addEventListener('pointerdown', (ev) => {
          if (onNoteClick) { ev.preventDefault(); onNoteClick(note, ev); }
        });

        if (note.rest) {
          let kind = (DURATIONS.find(d => d.ticks === note.dur) || {}).type
            || (RESTS.find(d => d.ticks === note.dur) || {}).type || 'quarter';
          const dots = note.dur === 72 || note.dur === 36 || note.dur === 144 ? 1 : 0;
          drawRest(g2, kind, cx, y0, s, dots, ink);
          if (selectedId === note.id) {
            el('rect', {
              x: cursor + 0.15 * s, y: y0 + 1.1 * s, width: w - 0.3 * s, height: 2.2 * s,
              rx: 0.45 * s, fill: 'rgba(200,150,62,0.07)', stroke: '#b8863c', 'stroke-width': 0.13 * s
            }, g2);
          }
          noteNodes.set(note.id, g2);
          cursor += w;
          return;
        }

        const sp = spell(absMidiOf(project, note), layout.fifths);
        const info = durationInfo(note.dur) || durationInfo(24);
        const yy = midiLine(y0, sp.step);
        const dir = sp.step >= 34 ? 'down' : 'up';
        const stemX = cx + (dir === 'down' ? -0.57 : 0.57) * s;

        // ledger lines
        for (let st = 40; st <= sp.step; st += 2) {
          el('line', { x1: cx - 1.0 * s, y1: midiLine(y0, st), x2: cx + 1.0 * s, y2: midiLine(y0, st), stroke: ink, 'stroke-width': 0.11 * s }, g2);
        }
        for (let st = 28; st >= sp.step; st -= 2) {
          el('line', { x1: cx - 1.0 * s, y1: midiLine(y0, st), x2: cx + 1.0 * s, y2: midiLine(y0, st), stroke: ink, 'stroke-width': 0.11 * s }, g2);
        }

        // accidental before the head
        if (sp.drawn !== 0) {
          const kind = sp.drawn > 0 ? 'sharp' : 'flat';
          const wAcc = (GLYPHS[kind].bbox[2] - GLYPHS[kind].bbox[0]) * s;
          let ax = cx - 0.62 * s - wAcc - 0.12 * s;
          if (Math.abs(sp.drawn) === 2) {
            drawAccidental(g2, kind, ax - wAcc * 0.85, yy, s);
          }
          drawAccidental(g2, kind, ax, yy, s);
        }

        // beginner label (drawn before the stem so the stem stays crisp)
        if (showLabels) {
          const label = noteLabel(sp, project.tonic, labelMode);
          elText(label, {
            x: cx - 0.1 * s, y: y0 - 1.15 * s,
            'font-size': Math.max(8, 1.0 * s), 'text-anchor': 'middle',
            fill: print ? '#444' : '#96773f', class: 'note-label', 'font-weight': 500,
            stroke: print ? '#fff' : '#fbf8f1', 'stroke-width': Math.max(1.6, 0.34 * s), 'paint-order': 'stroke'
          }, g2);
        }

        // notehead
        noteHead(g2, info.open ? (info.type === 'whole' ? 'headWhole' : 'headHalf') : 'headBlack', cx, yy, s, ink);

        // stem & flags
        let tip = null;
        if (info.stem) {
          const len = 3.45 * s;
          const y1 = yy + (dir === 'down' ? len : -len);
          el('line', { x1: stemX, y1: yy, x2: stemX, y2: y1, stroke: ink, 'stroke-width': 0.13 * s }, g2);
          tip = { x: stemX, y: y1, dir };
          if (info.flags && !beamed.has(idx)) {
            const name = 'flag' + (info.flags === 2 ? '16' : '8') + (dir === 'up' ? 'Up' : 'Down');
            drawGlyph(g2, name, stemX, y1, s, ink);
            for (let f = 1; f < info.flags; f++) {
              drawGlyph(g2, name, stemX, y1 + (dir === 'up' ? f * 0.75 * s : -f * 0.75 * s), s, ink);
            }
          }
        }
        if (beamed.has(idx) && tip) stems.push({ idx, ...tip, item });

        // dot
        if (info.dots) {
          const onLine = sp.step % 2 === 0;
          drawGlyph(g2, 'dot', cx + 0.9 * s, yy + (onLine ? -0.55 : 0) * s, s, ink);
        }

        // tuplet number
        if (info.tuplet) {
          elText(String(info.tuplet), {
            x: cx, y: Math.min(yy, y0) - 2.6 * s, 'font-size': 1.0 * s, 'text-anchor': 'middle',
            fill: ink, opacity: 0.75, 'font-style': 'italic'
          }, g2);
        }

        // lyric
        if (note.lyric) {
          elText(note.lyric, {
            x: cx, y: y0 + 4 * s + 2.85 * s, 'font-size': Math.max(10, 1.35 * s),
            'text-anchor': 'middle', fill: ink, class: 'lyric'
          }, g2);
        }

        // tie
        if (note.tie && idx < measure.items.length - 1) {
          const next = measure.items[idx + 1];
          if (next && !next.note.rest && next.note.relSemi === note.relSemi) {
            const nw = baseWidths[idx + 1] * spread;
            const nx = cx + w / 2 + nw / 2;
            const yTie = dir === 'up' ? yy + 0.85 * s : yy - 0.85 * s;
            const bend = dir === 'up' ? 1.5 : -1.5;
            el('path', {
              d: `M ${cx + 0.55 * s} ${yTie} Q ${(cx + nx) / 2} ${yTie + bend * s} ${nx - 0.55 * s} ${yTie}`,
              fill: 'none', stroke: ink, 'stroke-width': 0.13 * s
            }, g2);
          }
        }

        noteNodes.set(note.id, g2);
        cursor += w;
      });

      // beams
      groups.forEach(group => {
        const items = group.map(o => stems.find(st => st.idx === o.idx)).filter(Boolean);
        if (items.length < 2) return;
        const dir = items[0].dir;
        const tipY = dir === 'up' ? Math.min(...items.map(i => i.y)) : Math.max(...items.map(i => i.y));
        items.forEach(i => {
          el('line', { x1: i.x, y1: i.y, x2: i.x, y2: tipY, stroke: ink, 'stroke-width': 0.13 * s }, gy);
        });
        const maxFlags = Math.max(...group.map(o => (durationInfo(o.item.dur) || {}).flags || 0));
        for (let f = 0; f < maxFlags; f++) {
          const off = dir === 'up' ? -f * 0.62 * s : f * 0.62 * s;
          el('rect', {
            x: items[0].x - 0.02 * s, y: tipY + off - 0.17 * s,
            width: items[items.length - 1].x - items[0].x + 0.04 * s, height: 0.34 * s, fill: ink
          }, gy);
        }
      });

      // bar lines
      const endX = measureStartX + targetWidth - 0.5 * s;
      el('line', { x1: endX, y1: y0, x2: endX, y2: y0 + 4 * s, stroke: ink, 'stroke-width': 0.11 * s }, gy);
      if (mEntry.index === layout.totalMeasures - 1) {
        el('line', { x1: endX + 0.5 * s, y1: y0, x2: endX + 0.5 * s, y2: y0 + 4 * s, stroke: ink, 'stroke-width': 0.32 * s }, gy);
        el('line', { x1: endX + 0.18 * s, y1: y0, x2: endX + 0.18 * s, y2: y0 + 4 * s, stroke: ink, 'stroke-width': 0.11 * s }, gy);
      }
      if (mi === system.measures.length - 1) {
        const end = mEntry.index === layout.totalMeasures - 1 ? endX + 0.5 * s : endX;
        staffLines.forEach(l => l.setAttribute('x2', String(end)));
      }
      if (mi === 0 && !(layout.pickupTicks > 0 && mEntry.index === 0)) {
        elText(String(mEntry.index + 1), {
          x: measureStartX - 0.1 * s, y: y0 - 1.5 * s, 'font-size': Math.max(9, 0.95 * s),
          fill: print ? '#777' : '#9a8770', 'text-anchor': 'start', class: 'bar-number'
        }, gy);
      }
      x = measureStartX + targetWidth;
    });
  });

  container.innerHTML = '';
  container.appendChild(svg);
  return { svg, noteNodes, layout };
}

export function setPlaying(svg, noteId, on = true) {
  if (!svg) return;
  const node = svg.querySelector(`[data-note-id="${noteId}"]`);
  if (node) node.classList.toggle('is-playing', on);
}

export function clearPlaying(svg) {
  if (!svg) return;
  svg.querySelectorAll('.is-playing').forEach(n => n.classList.remove('is-playing'));
}
