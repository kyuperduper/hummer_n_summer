#!/usr/bin/env python3
"""허머앤서머 · Hummer & Summer — browser end-to-end checks.

Runs the real app in Chromium at a phone (390x844) and a desktop (1280x800)
viewport: loading, hum analysis, key changes, note editing, lyrics, playback
highlight, MIDI / MusicXML / JSON downloads, print layout, PWA offline cache,
console errors and horizontal overflow. Also records through the fake
microphone to exercise the real MediaRecorder + analysis path.

Usage: python3 tests/e2e.py [--headed]
"""
import json
import os
import pathlib
import subprocess
import sys
import threading
import functools
import http.server
import socketserver
import tempfile
import time
import xml.etree.ElementTree as ET

from playwright.sync_api import sync_playwright, expect

ROOT = pathlib.Path(__file__).resolve().parent.parent
WORKSPACE = pathlib.Path(os.environ.get('HUMSCORE_SHOTS', '/workspace' if pathlib.Path('/workspace').exists() else ROOT))
PORT = int(os.environ.get('HUMSCORE_PORT', 8931))
BASE = f'http://127.0.0.1:{PORT}'
SHOT_DIR = WORKSPACE / 'screenshots'
SHOT_DIR.mkdir(parents=True, exist_ok=True)

results = []


def check(name, condition, detail=''):
    results.append({'check': name, 'ok': bool(condition), 'detail': str(detail)[:400]})
    print(('PASS ' if condition else 'FAIL ') + name + ((' — ' + str(detail)[:240]) if detail else ''))
    return bool(condition)


class Handler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()

    def log_message(self, *args):
        pass


def serve():
    handler = functools.partial(Handler, directory=str(ROOT))
    socketserver.TCPServer.allow_reuse_address = True
    httpd = socketserver.TCPServer(('127.0.0.1', PORT), handler)
    httpd.serve_forever()


def note_count(page):
    return page.evaluate("() => window.__humscore.editor.project.notes.filter(n => !n.rest).length")


def wait_notes(page, minimum=8, timeout=120000):
    page.wait_for_function(
        "() => window.__humscore && window.__humscore.editor.project.notes.filter(n=>!n.rest).length >= %d" % minimum,
        timeout=timeout)


def analyse_sample(page):
    page.click('#btn-empty-sample')
    wait_notes(page)
    page.wait_for_timeout(300)


def analysis_state(page):
    return page.evaluate("() => window.__humscore.state.lastAnalysis")


def collect_errors(page, bucket):
    page.on('console', lambda m: bucket.append(f'{m.type}: {m.text}') if m.type == 'error' else None)
    page.on('pageerror', lambda e: bucket.append(f'pageerror: {e}'))


def key_glyph_count(page):
    return page.evaluate("() => Math.max(...[...document.querySelectorAll('.score-svg .system')].map(sys => sys.querySelectorAll('.accidental').length), 0)")


def first_note_y(page):
    return page.evaluate("""() => {
      const head = document.querySelector('.score-svg .note-item ellipse, .score-svg .note-item path');
      const g = document.querySelector('.score-svg .note-item');
      return g ? g.getBoundingClientRect().top : null;
    }""")


def start_state(page):
    return page.inner_text('#start-state')


def run_reference(page, label, errs):
    """Reference pitch ('도') button: label follows the key, octave toggle."""
    page.click('[data-tab="sound"]')
    page.wait_for_timeout(150)
    check(f'{label}: reference button visible', page.is_visible('#btn-reference'))
    check(f'{label}: reference label starts on the key tonic', page.inner_text('#reference-note') == 'C4',
          page.inner_text('#reference-note'))

    page.click('#btn-reference')
    page.wait_for_timeout(250)
    midi = page.evaluate("() => window.__humscore.state.lastReferenceMidi")
    check(f'{label}: reference sounds C4 in C major', midi == 60, midi)

    page.click('#ref-octave-seg button[data-ref-oct="3"]')
    page.wait_for_timeout(150)
    check(f'{label}: octave toggle drops the label to C3', page.inner_text('#reference-note') == 'C3',
          page.inner_text('#reference-note'))
    page.click('#btn-reference')
    page.wait_for_timeout(200)
    midi = page.evaluate("() => window.__humscore.state.lastReferenceMidi")
    check(f'{label}: low reference sounds C3', midi == 48, midi)
    page.click('#ref-octave-seg button[data-ref-oct="4"]')
    page.wait_for_timeout(150)

    page.select_option('#key-select', 'G|major')
    page.wait_for_timeout(250)
    check(f'{label}: reference label follows the key to G4', page.inner_text('#reference-note') == 'G4',
          page.inner_text('#reference-note'))
    page.click('#btn-reference')
    page.wait_for_timeout(200)
    midi = page.evaluate("() => window.__humscore.state.lastReferenceMidi")
    check(f'{label}: reference sounds G4 after the key change', midi == 67, midi)

    page.click('#ref-octave-seg button[data-ref-oct="3"]')
    page.wait_for_timeout(150)
    page.click('#btn-reference')
    page.wait_for_timeout(200)
    midi = page.evaluate("() => window.__humscore.state.lastReferenceMidi")
    check(f'{label}: G4/G3 octave toggle changes the pitch', midi == 55, midi)
    page.click('#ref-octave-seg button[data-ref-oct="4"]')

    page.select_option('#key-select', 'Eb|major')
    page.wait_for_timeout(250)
    flat = page.evaluate("() => [document.querySelector('#reference-note').textContent, window.__humscore.referenceMidi()]")
    check(f'{label}: flat key keeps its spelling (Eb4)', flat[0] == 'Eb4' and flat[1] == 63, str(flat))

    page.select_option('#key-select', 'A|minor')
    page.wait_for_timeout(250)
    minor = page.evaluate("() => [document.querySelector('#reference-note').textContent, window.__humscore.referenceMidi()]")
    check(f'{label}: minor key references its own tonic (A4)', minor[0] == 'A4' and minor[1] == 69, str(minor))

    page.select_option('#key-select', 'C|major')
    page.wait_for_timeout(250)
    check(f'{label}: reference back to C4', page.inner_text('#reference-note') == 'C4',
          page.inner_text('#reference-note'))
    check(f'{label}: reference did not disturb the score', note_count(page) >= 12, note_count(page))
    overflow = page.evaluate('() => document.documentElement.scrollWidth - window.innerWidth')
    check(f'{label}: reference row fits without overflow', overflow <= 0, f'{overflow}px')
    check(f'{label}: reference adds no console errors', len(errs) == 0, '; '.join(errs[:3]) if errs else 'clean')


def set_offset(page, value):
    page.click(f'#start-steps button[data-offset="{value}"]')
    page.wait_for_function(
        "() => Math.round(window.__humscore.editor.project.startOffset || 0) === %d" % value,
        timeout=8000)
    page.wait_for_timeout(150)


def run_start_point(page, label, errs):
    """Start-point / pickup-measure re-flow on the analysed sample."""
    page.wait_for_function("() => window.__humscore && window.__humscore.hasRaw()", timeout=20000)
    check(f'{label}: start point available after analysis', page.inner_text('#start-state') == '정박 시작',
          start_state(page))
    check(f'{label}: seven start steps offered', page.locator('#start-steps button').count() == 7,
          page.locator('#start-steps button').count())

    # --- half-bar pickup -------------------------------------------------
    set_offset(page, 96)
    state = start_state(page)
    check(f'{label}: half-bar pickup label', '반마디(2박) 일찍 시작' in state, state)
    info = page.evaluate("""() => {
      const hs = window.__humscore;
      const p = hs.editor.project;
      const l = hs.layoutScore(p, { width: 800, space: 10 });
      const notes = p.notes;
      const firstSounding = notes.find(n => !n.rest);
      return { pickup: l.pickupTicks, measures: l.totalMeasures, firstSrc: firstSounding && firstSounding.src,
               offset: p.startOffset, cutoff: p.raw.cut };
    }""")
    check(f'{label}: pickup measure engraved', info['pickup'] == 96 and info['measures'] >= 2, str(info))
    check(f'{label}: score redrawn after pickup', page.locator('.score-svg .note-item').count() > 8)
    overflow = page.evaluate('() => document.documentElement.scrollWidth - window.innerWidth')
    check(f'{label}: no overflow after pickup', overflow <= 0, f'{overflow}px')
    page.screenshot(path=str(SHOT_DIR / f'humscore-pickup-{label}.png'))

    # --- one beat late: leading rest -------------------------------------
    set_offset(page, -48)
    state = start_state(page)
    check(f'{label}: late start label', '1박 늦게 시작' in state, state)
    lead = page.evaluate("() => { const n = window.__humscore.editor.project.notes; return { rest: !!n[0].rest, dur: n[0].dur }; }")
    check(f'{label}: leading rest fills the bar', lead['rest'] and lead['dur'] == 48, str(lead))

    # --- back to the beat ------------------------------------------------
    set_offset(page, 0)
    check(f'{label}: back to the beat', start_state(page) == '정박 시작', start_state(page))

    # --- "이 음을 1마디 1박으로" -------------------------------------------
    target = page.evaluate("""() => {
      const p = window.__humscore.editor.project;
      const sounding = p.notes.filter(n => !n.rest);
      const n = sounding[3];
      return { id: n.id, src: n.src, relSemi: n.relSemi };
    }""")
    page.click(f'.note-item[data-note-id="{target["id"]}"] .note-hit')
    page.wait_for_timeout(250)
    page.click('#btn-start-here')
    page.wait_for_timeout(400)
    after = page.evaluate("""() => {
      const hs = window.__humscore;
      const p = hs.editor.project;
      const first = p.notes.find(n => !n.rest);
      const before = p.notes.filter(n => !n.rest).length;
      return { cut: p.raw.cut, offset: p.startOffset, firstSrc: first && first.src,
               firstSemi: first && first.relSemi, count: before };
    }""")
    check(f'{label}: start cut at the selected note', after['cut'] == target['src'],
          f"cut {after['cut']} vs src {target['src']}")
    check(f'{label}: selected note becomes the first note',
          after['firstSrc'] == after['cut'] and after['firstSemi'] == target['relSemi'], str(after))
    check(f'{label}: earlier notes dropped', after['count'] == note_count(page) and after['count'] >= 8, str(after))
    check(f'{label}: offset reset for the cut', round(after['offset'] or 0) == 0, str(after))

    page.click('#btn-undo')
    page.wait_for_timeout(400)
    restored = page.evaluate("() => ({ cut: window.__humscore.editor.project.raw.cut, n: window.__humscore.editor.project.notes.filter(n => !n.rest).length })")
    check(f'{label}: undo restores the full melody', restored['cut'] == 0 and restored['n'] >= 12, str(restored))

    # --- BPM and grid re-fit from the raw notes ---------------------------
    page.click('[data-tab="sound"]')
    page.wait_for_timeout(200)
    before_ticks = page.evaluate("() => window.__humscore.editor.project.notes.reduce((a, n) => a + n.dur, 0)")
    page.fill('#bpm-input', '120')
    page.dispatch_event('#bpm-input', 'change')
    page.wait_for_timeout(700)
    after = page.evaluate("""() => {
      const p = window.__humscore.editor.project;
      return { bpm: p.bpm, ticks: p.notes.reduce((a, n) => a + n.dur, 0),
               notes: p.notes.filter(n => !n.rest).length };
    }""")
    check(f'{label}: BPM change re-fits the score', after['bpm'] == 120 and after['ticks'] > before_ticks
          and after['notes'] >= 12, f"{before_ticks} -> {after['ticks']}, {after['notes']} notes")
    page.click('#grid-seg button[data-grid="1/8"]')
    page.wait_for_timeout(700)
    grid = page.evaluate("() => window.__humscore.editor.project.grid")
    check(f'{label}: grid change re-fits the score', grid == '1/8' and note_count(page) >= 12, grid)
    page.click('#grid-seg button[data-grid="1/16"]')

    # --- "속도 맞춤": fit the score back to the tempo the take was hummed at ---
    est = page.evaluate("() => window.__humscore.editor.project.raw.estimatedBpm")
    check(f'{label}: analysis recorded the tempo it estimated', isinstance(est, int) and 64 <= est <= 136, est)
    page.click('#bpm-fit')
    page.wait_for_timeout(800)
    fit = page.evaluate("""() => ({ bpm: window.__humscore.editor.project.bpm,
                                     toast: (document.querySelector('#toast') || {}).textContent || '' })""")
    check(f'{label}: "속도 맞춤" refits the score to the sung tempo', fit['bpm'] == est, str(fit))
    check(f'{label}: "속도 맞춤" says which tempo it used', '속도' in fit['toast'], fit['toast'])

    page.fill('#bpm-input', '96')
    page.dispatch_event('#bpm-input', 'change')
    page.wait_for_timeout(600)

    check(f'{label}: start point leaves no console errors', len(errs) == 0, '; '.join(errs[:3]) if errs else 'clean')
    page.wait_for_timeout(150)


def run_common(page, label, mobile):
    errs = []
    collect_errors(page, errs)
    vendor_responses = {}
    page.on('response', lambda r: vendor_responses.__setitem__(r.url, r.status)
            if '/vendor/basic-pitch/' in r.url else None)
    page.goto(f'{BASE}/web/index.html', wait_until='networkidle')
    page.wait_for_timeout(400)

    check(f'{label}: title', '허머앤서머' in page.title(), page.title())
    check(f'{label}: brand', '허머앤서머' in page.inner_text('.brand-name'))
    check(f'{label}: manifest linked', page.get_attribute('link[rel=manifest]', 'href') == './manifest.webmanifest')
    overflow = page.evaluate('() => document.documentElement.scrollWidth - window.innerWidth')
    check(f'{label}: no horizontal overflow', overflow <= 0, f'{overflow}px')
    check(f'{label}: empty state visible', page.is_visible('#empty-state'))
    check(f'{label}: recording save waits for a recording',
          page.evaluate("() => document.querySelector('#btn-save-wav').disabled"))

    # --- hum → score -------------------------------------------------------
    analyse_sample(page)
    n = note_count(page)
    check(f'{label}: sample hum becomes notes', n >= 12, f'{n} notes')

    # --- Spotify Basic Pitch runs the real model, locally ------------------
    ai = analysis_state(page)
    check(f'{label}: AI Basic Pitch engine transcribed the hum',
          ai and ai.get('engine') == 'basic-pitch', ai)
    check(f'{label}: AI inference ran, no YIN fallback', ai and not ai.get('fallback'), ai)
    check(f'{label}: AI backend is WebGL (or CPU fallback)', ai and ai.get('backend') in ('webgl', 'cpu'), ai)
    check(f'{label}: AI found exactly the 14 sample notes', n == 14 and ai and ai.get('notes') == 14,
          f'{n} notes, {ai}')
    vendor_urls = [u for u in vendor_responses if '/vendor/basic-pitch/' in u]
    check(f'{label}: AI runtime + weights loaded from local vendor files', len(vendor_urls) >= 3, vendor_urls)
    check(f'{label}: every AI vendor file answered 200',
          bool(vendor_urls) and all(vendor_responses[u] == 200 for u in vendor_urls), vendor_responses)
    check(f'{label}: model weights fetched from the same origin (no CDN)',
          all(u.startswith(BASE) for u in vendor_urls), vendor_urls[:2])
    check(f'{label}: score svg rendered', page.locator('.score-svg').count() == 1)
    check(f'{label}: lyrics row reserved', page.evaluate("() => !!document.querySelector('.score-svg .note-item')"))
    errors_now = len(errs)

    # --- start point / pickup measure -------------------------------------
    run_start_point(page, label, errs)

    # --- key transposition -------------------------------------------------
    page.select_option('#key-select', 'G|major')
    page.wait_for_timeout(250)
    g_glyphs = key_glyph_count(page)
    y_g = first_note_y(page)
    check(f'{label}: G major key signature', g_glyphs == 1, f'{g_glyphs} accidental(s)')
    page.select_option('#key-select', 'Eb|major')
    page.wait_for_timeout(250)
    eb_glyphs = key_glyph_count(page)
    check(f'{label}: Eb major key signature', eb_glyphs == 3, f'{eb_glyphs} accidental(s)')
    page.select_option('#key-select', 'C|major')
    page.wait_for_timeout(250)
    check(f'{label}: C major clears key signature', key_glyph_count(page) == 0)
    base_after = page.evaluate("() => window.__humscore.editor.project.baseMidi")
    check(f'{label}: key changes keep the register', abs(base_after - 60) <= 1, f'base {base_after}')

    # octave +-1
    oct_before = page.evaluate("() => window.__humscore.editor.project.octaveShift")
    page.click('#oct-up')
    page.wait_for_timeout(150)
    oct_after = page.evaluate("() => window.__humscore.editor.project.octaveShift")
    check(f'{label}: octave shift control', oct_after == oct_before + 1, f'{oct_before} -> {oct_after}')
    page.click('#oct-down')

    # --- reference pitch (key tonic) and octave toggle ---------------------
    run_reference(page, label, errs)

    # --- note editing ------------------------------------------------------
    page.click('.note-item')
    page.wait_for_timeout(200)
    check(f'{label}: note selection', page.is_visible('#selection-info'))
    pitch_before = page.evaluate("() => window.__humscore.editor.selected.relSemi")
    page.click('#btn-pitch-up')
    page.wait_for_timeout(200)
    pitch_after = page.evaluate("() => window.__humscore.editor.selected.relSemi")
    check(f'{label}: pitch up', pitch_after == pitch_before + 1, f'{pitch_before}->{pitch_after}')
    page.click('#btn-undo')
    page.wait_for_timeout(150)
    check(f'{label}: undo', page.evaluate("() => window.__humscore.editor.selected.relSemi") == pitch_before)
    dur_before = page.evaluate("() => window.__humscore.editor.selected.dur")
    page.click('#btn-dur-long')
    page.wait_for_timeout(200)
    dur_after = page.evaluate("() => window.__humscore.editor.selected.dur")
    check(f'{label}: duration change', dur_after != dur_before, f'{dur_before}->{dur_after}')
    page.click('#btn-undo')
    page.wait_for_timeout(150)

    # --- lyrics ------------------------------------------------------------
    page.fill('#lyric-input', '반')
    page.click('#lyric-next')
    page.wait_for_timeout(250)
    lyrics = page.evaluate("() => window.__humscore.editor.project.notes.filter(n=>n.lyric).length")
    check(f'{label}: single lyric entry', lyrics >= 1, f'{lyrics} notes with lyrics')

    page.click('#btn-bulk-lyrics')
    page.wait_for_timeout(250)
    page.fill('#bulk-text', '작은 별이 빛나요')
    page.select_option('#bulk-mode', 'syllable')
    page.wait_for_timeout(200)
    chips = page.locator('.preview-chip').count()
    check(f'{label}: bulk lyric preview', chips >= 5, f'{chips} chips')
    page.click('#bulk-apply')
    page.wait_for_timeout(300)
    lyrics2 = page.evaluate("() => window.__humscore.editor.project.notes.filter(n=>n.lyric).length")
    check(f'{label}: bulk lyrics applied', lyrics2 >= 6, f'{lyrics2} notes with lyrics')
    check(f'{label}: lyric drawn on score', page.evaluate("() => document.querySelectorAll('.score-svg text.lyric').length") >= 3)

    # --- playback highlight ------------------------------------------------
    page.click('#btn-play')
    page.wait_for_timeout(900)
    playing = page.locator('.note-item.is-playing').count()
    check(f'{label}: playback highlights notes', playing >= 1, f'{playing} highlighted')
    progress = page.evaluate("() => parseFloat(document.querySelector('#progress-fill').style.width) || 0")
    check(f'{label}: playback progress moves', progress > 0, f'{progress}%')
    page.click('#btn-stop')
    page.wait_for_timeout(250)

    # --- downloads ---------------------------------------------------------
    page.click('[data-tab="export"]')
    page.wait_for_timeout(250)

    # --- raw recording WAV download ----------------------------------------
    buffer_rate = page.evaluate("() => window.__humscore.state.audioBuffer && window.__humscore.state.audioBuffer.sampleRate")
    page.click('[data-tab="sound"]')
    page.wait_for_timeout(200)
    check(f'{label}: recording save enabled after analysis',
          page.evaluate("() => !document.querySelector('#btn-save-wav').disabled"))
    with page.expect_download() as dl:
        page.click('#btn-save-wav')
    wav_path = dl.value.path()
    wav_bytes = pathlib.Path(wav_path).read_bytes()
    wav_ok = (wav_bytes[:4] == b'RIFF' and wav_bytes[8:12] == b'WAVE'
              and int.from_bytes(wav_bytes[22:24], 'little') == 1
              and int.from_bytes(wav_bytes[24:28], 'little') == buffer_rate
              and len(wav_bytes) > 8000)
    check(f'{label}: recording WAV download', wav_ok,
          f'{len(wav_bytes)} bytes, {buffer_rate} Hz, {dl.value.suggested_filename}')
    check(f'{label}: WAV keeps the recording length',
          int.from_bytes(wav_bytes[40:44], 'little') == len(wav_bytes) - 44,
          int.from_bytes(wav_bytes[40:44], 'little'))
    page.click('[data-tab="export"]')
    page.wait_for_timeout(200)
    with page.expect_download() as dl:
        page.click('#btn-midi')
    midi_path = dl.value.path()
    midi_bytes = pathlib.Path(midi_path).read_bytes()
    check(f'{label}: MIDI download', midi_bytes[:4] == b'MThd' and b'MTrk' in midi_bytes, f'{len(midi_bytes)} bytes')

    with page.expect_download() as dl:
        page.click('#btn-musicxml')
    xml_path = dl.value.path()
    xml_text = pathlib.Path(xml_path).read_text(encoding='utf-8')
    try:
        tree = ET.fromstring(xml_text)
        xml_ok = tree.tag == 'score-partwise'
        measures = len(tree.findall('.//measure'))
        xml_notes = len(tree.findall('.//note'))
    except Exception as exc:  # noqa: BLE001
        xml_ok, measures, xml_notes = False, 0, 0
        print('xml parse error', exc)
    check(f'{label}: MusicXML download', xml_ok and measures >= 1 and xml_notes >= 8, f'{measures} measures, {xml_notes} notes')

    with page.expect_download() as dl:
        page.click('#btn-json-save')
    json_path = dl.value.path()
    project = json.loads(pathlib.Path(json_path).read_text(encoding='utf-8'))
    check(f'{label}: project JSON download', project.get('app') == 'hummer-and-summer' and len(project.get('notes', [])) >= 8)

    # --- print layout ------------------------------------------------------
    page.evaluate('() => { window.__printCalled = 0; window.print = () => { window.__printCalled += 1; }; }')
    page.click('#btn-print-card')
    page.wait_for_timeout(500)
    check(f'{label}: print invoked', page.evaluate('() => window.__printCalled') == 1)
    check(f'{label}: print sheet rendered', page.locator('#print-root .score-svg').count() == 1)
    print_title = page.inner_text('#print-root .print-title')
    check(f'{label}: print title + meta', '작은 별' in print_title and 'C' in page.inner_text('#print-root .print-sub'))
    page.emulate_media(media='print')
    app_display = page.evaluate("() => getComputedStyle(document.querySelector('.app')).display")
    print_display = page.evaluate("() => getComputedStyle(document.querySelector('#print-root')).display")
    check(f'{label}: print hides the app chrome', app_display == 'none', app_display)
    check(f'{label}: print shows only the sheet', print_display == 'block', print_display)
    pdf_path = str(WORKSPACE / 'screenshots' / f'humscore-print-{label}.pdf')
    page.pdf(path=pdf_path, format='A4')
    check(f'{label}: PDF generated', os.path.getsize(pdf_path) > 5000, f'{os.path.getsize(pdf_path)} bytes')
    page.emulate_media(media='screen')

    # --- PWA ---------------------------------------------------------------
    sw_ok = page.evaluate("""async () => {
      if (!('serviceWorker' in navigator)) return false;
      const reg = await navigator.serviceWorker.getRegistration();
      return !!reg;
    }""")
    check(f'{label}: service worker registered', sw_ok)
    manifest = page.evaluate("""async () => {
      const r = await fetch('./manifest.webmanifest');
      const j = await r.json();
      return {name: j.name, short: j.short_name, icons: (j.icons || []).length, start: j.start_url};
    }""")
    check(f'{label}: manifest name', '허머앤서머' in manifest['name'] and manifest['short'] == '허머앤서머', manifest)
    check(f'{label}: manifest icons', manifest['icons'] >= 3, manifest['icons'])

    # --- screenshots -------------------------------------------------------
    page.click('[data-tab="edit"]')
    page.evaluate('() => window.scrollTo(0, 0)')
    page.wait_for_timeout(400)
    shot = str(SHOT_DIR / ('humscore-mobile.png' if mobile else 'humscore-desktop.png'))
    page.screenshot(path=shot, full_page=False)
    check(f'{label}: screenshot saved', os.path.exists(shot), shot)
    final_overflow = page.evaluate('() => document.documentElement.scrollWidth - window.innerWidth')
    check(f'{label}: no overflow after editing', final_overflow <= 0, f'{final_overflow}px')
    check(f'{label}: no console errors', len(errs) == 0, '; '.join(errs[:3]) if errs else 'clean')
    return errs


def run_offline(context, label):
    page = context.new_page()
    errs = []
    collect_errors(page, errs)
    page.on('dialog', lambda d: d.accept())
    page.goto(f'{BASE}/web/index.html', wait_until='networkidle')
    page.wait_for_timeout(800)
    page.evaluate("() => navigator.serviceWorker.ready")
    page.wait_for_timeout(600)
    context.set_offline(True)
    try:
        page.reload(wait_until='domcontentloaded')
        page.wait_for_timeout(700)
        ok = page.evaluate("() => !!document.querySelector('.brand-name') && document.querySelector('.brand-name').textContent.includes('허머앤서머')")
        check(f'{label}: offline reload from cache', ok)
        # The AI engine itself must work offline: model + runtime come from the
        # service-worker precache, never from a CDN.
        if ok:
            # A reloaded studio restores the last autosaved song; start empty.
            if not page.is_visible('#empty-state'):
                page.click('#btn-new')
                page.wait_for_timeout(400)
            analyse_sample(page)
            ai = analysis_state(page)
            vendor_ok = page.evaluate("""async () => {
              const urls = ['./vendor/basic-pitch/basic-pitch.bundle.js',
                            './vendor/basic-pitch/model/model.json'];
              const out = [];
              for (const u of urls) {
                const r = await fetch(u);
                out.push([u, r.status, (await r.arrayBuffer()).byteLength]);
              }
              return out;
            }""")
            check(f'{label}: offline AI transcription with the real model',
                  ai and ai.get('engine') == 'basic-pitch' and not ai.get('fallback') and note_exists(page),
                  ai)
            check(f'{label}: offline model files served from cache',
                  all(v[1] == 200 and v[2] > 1000 for v in vendor_ok), vendor_ok)
            check(f'{label}: offline analysis raises no console errors', len(errs) == 0, '; '.join(errs[:3]))
    except Exception as exc:  # noqa: BLE001
        check(f'{label}: offline reload from cache', False, str(exc)[:200])
    finally:
        context.set_offline(False)
        page.close()


def note_exists(page):
    return page.evaluate("() => window.__humscore.editor.project.notes.filter(n => !n.rest).length") >= 12


def run_fallback(browser, label):
    """If the AI runtime cannot start at all, the studio still makes a score
    through the YIN path — and says so."""
    ctx = browser.new_context(viewport={'width': 1280, 'height': 800}, service_workers='block')
    page = ctx.new_page()
    page.route('**/vendor/basic-pitch/basic-pitch.bundle.js', lambda route: route.abort())
    page.goto(f'{BASE}/web/index.html', wait_until='networkidle')
    page.wait_for_timeout(400)
    analyse_sample(page)
    ai = analysis_state(page)
    check(f'{label}: AI runtime failure falls back to the YIN engine',
          ai and ai.get('engine') == 'yin' and ai.get('fallback') is True, ai)
    n = note_count(page)
    check(f'{label}: fallback still produces a score', n >= 12, f'{n} notes')
    toast_text = page.evaluate("() => (document.querySelector('#toast') || {}).textContent || ''")
    check(f'{label}: fallback reason is recorded', bool(ai and ai.get('reason')), ai)
    check(f'{label}: fallback is announced to the user', '기본 엔진' in toast_text, toast_text[:120])
    ctx.close()


def run_recording(browser, label):
    """Exercise the real microphone path through Chromium's fake audio device."""
    wav = ROOT / 'tests' / 'fixtures' / 'hum.wav'
    ctx = browser.new_context(
        viewport={'width': 1280, 'height': 800},
        permissions=['microphone']
    )
    page = ctx.new_page()
    errs = []
    collect_errors(page, errs)
    page.goto(f'{BASE}/web/index.html', wait_until='networkidle')
    page.wait_for_timeout(400)
    page.select_option('#countin-select', '1')
    check(f'{label}: sound click during recording is off by default',
          not page.is_checked('#record-click-check'), page.is_checked('#record-click-check'))
    check(f'{label}: visual beat indicator is hidden before recording', not page.is_visible('#beat-visual'))
    page.screenshot(path=str(ROOT / 'screenshots' / 'app-record-before.png'))
    page.click('#record-btn')
    page.wait_for_timeout(900)
    recording = page.evaluate("() => document.querySelector('#record-btn').classList.contains('recording')")
    check(f'{label}: microphone opens and records', recording)
    check(f'{label}: visual beat indicator appears', page.is_visible('#beat-visual'))
    first_beat = page.inner_text('#beat-number')
    page.wait_for_timeout(750)
    next_beat = page.inner_text('#beat-number')
    check(f'{label}: visual beat pulses through the bar',
          first_beat in '1234' and next_beat in '1234' and first_beat != next_beat,
          f'{first_beat} -> {next_beat}')
    # Wait until the count-in is over and the take has begun.
    page.wait_for_function(
        "() => { const r = window.__humscore.recorder; return r.ctx && r.ctx.currentTime > r.recordStartAt + 0.2; }",
        timeout=8000)
    page.wait_for_timeout(500)
    click_state = page.evaluate("""() => {
      const r = window.__humscore.recorder;
      return { metroBus: r.metroBus === null, clicks: r.clickTimes, start: r.recordStartAt,
               during: r.clickDuringRecording, mode: document.querySelector('#beat-mode').textContent };
    }""")
    check(f'{label}: click bus is closed once the take starts', click_state['metroBus'], click_state)
    check(f'{label}: no click is scheduled at or after the downbeat',
          bool(click_state['clicks']) and all(t < click_state['start'] for t in click_state['clicks']),
          click_state['clicks'])
    check(f'{label}: visual beat says recording', click_state['mode'] == '녹음 중', click_state['mode'])
    check(f'{label}: visual beat stays visible while recording', page.is_visible('#beat-visual'))
    levels = []
    for _ in range(6):
        page.wait_for_timeout(250)
        levels.append(page.evaluate("() => parseFloat(document.querySelector('#level-fill').style.width) || 0"))
    check(f'{label}: input level meter moves', max(levels) > 0, f'max {max(levels)}%')
    live = page.evaluate("() => document.querySelector('#monitor-note').textContent")
    check(f'{label}: live pitch readout', live not in ('', '—'), live)
    page.wait_for_timeout(7000)
    page.click('#record-btn')
    try:
        wait_notes(page, minimum=6, timeout=150000)
        ok = True
    except Exception:  # noqa: BLE001
        ok = False
    n = note_count(page) if ok else 0
    key = page.evaluate("() => window.__humscore.editor.project.tonic + ' ' + window.__humscore.editor.project.mode") if ok else ''
    ai = analysis_state(page) if ok else None
    check(f'{label}: recording transcribed to score', ok and n >= 6, f'{n} notes, {key}')
    check(f'{label}: recording transcribed by the AI model', bool(ai) and ai.get('engine') == 'basic-pitch', ai)

    # The earphone option keeps the click running past the downbeat (default off).
    page.evaluate("""() => window.__humscore.recorder.start({
      bpm: 120, timeSig: '4/4', countIn: 1, metronome: true, clickDuringRecording: true
    })""")
    page.wait_for_timeout(400)
    during = page.evaluate("""() => {
      const r = window.__humscore.recorder;
      return { clicks: r.clickTimes.length, start: r.recordStartAt, last: Math.max(...r.clickTimes),
               during: r.clickDuringRecording };
    }""")
    check(f'{label}: earphone option schedules clicks past the downbeat',
          during['during'] and during['clicks'] > 4 and during['last'] > during['start'] + 1, during)
    page.evaluate("() => window.__humscore.recorder.stop()")
    page.wait_for_timeout(300)
    check(f'{label}: visual beat hides when recording stops', not page.is_visible('#beat-visual'))
    check(f'{label}: recording has no console errors', len(errs) == 0, ' / '.join(errs[:2]))
    page.screenshot(path=str(ROOT / 'screenshots' / 'app-record-after.png'))
    ctx.close()


def main():
    thread = threading.Thread(target=serve, daemon=True)
    thread.start()
    time.sleep(0.8)
    with sync_playwright() as p:
        args = ['--no-sandbox', '--disable-dev-shm-usage', '--autoplay-policy=no-user-gesture-required']
        browser = p.chromium.launch(args=args + [
            '--use-fake-ui-for-media-stream',
            '--use-fake-device-for-media-stream',
            f'--use-file-for-fake-audio-capture={ROOT / "tests" / "fixtures" / "hum.wav"}',
        ])
        ctx_desktop = browser.new_context(
            viewport={'width': 1280, 'height': 800},
            permissions=['microphone'],
            accept_downloads=True,
        )
        ctx_desktop.add_init_script("window.print = () => { window.__printCalled = (window.__printCalled||0)+1; };")
        page = ctx_desktop.new_page()
        run_common(page, 'desktop', mobile=False)
        run_offline(ctx_desktop, 'desktop')
        ctx_desktop.close()

        ctx_mobile = browser.new_context(
            viewport={'width': 390, 'height': 844},
            device_scale_factor=2,
            is_mobile=True,
            has_touch=True,
            accept_downloads=True,
        )
        ctx_mobile.add_init_script("window.print = () => { window.__printCalled = (window.__printCalled||0)+1; };")
        page_m = ctx_mobile.new_page()
        run_common(page_m, 'mobile', mobile=True)
        ctx_mobile.close()

        run_recording(browser, 'desktop')
        run_fallback(browser, 'fallback')
        browser.close()

    passed = sum(1 for r in results if r['ok'])
    failed = [r for r in results if not r['ok']]
    summary = {
        'checks': len(results),
        'passed': passed,
        'failed': len(failed),
        'failures': failed,
        'results': results,
    }
    out = ROOT / 'tests' / 'e2e-results.json'
    out.write_text(json.dumps(summary, ensure_ascii=False, indent=2), encoding='utf-8')
    print(f'\n{passed}/{len(results)} checks passed. Results: {out}')
    return 0 if not failed else 1


if __name__ == '__main__':
    sys.exit(main())
