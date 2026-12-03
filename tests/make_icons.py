from playwright.sync_api import sync_playwright
import pathlib
base = pathlib.Path('/workspace/humscore/web/icons')
svg = (base / 'icon.svg').read_text()
with sync_playwright() as p:
    b = p.chromium.launch(args=['--no-sandbox'])
    for size, name in [(192, 'icon-192.png'), (512, 'icon-512.png'), (180, 'apple-touch-icon.png')]:
        pg = b.new_page(viewport={'width': size, 'height': size}, device_scale_factor=1)
        pg.set_content(f'<html><body style="margin:0">{svg.replace("<svg ", f"<svg width={size} height={size} ")}</body></html>')
        pg.screenshot(path=str(base / name), omit_background=True)
        pg.close()
    # maskable icon: keep artwork inside a 80% safe zone on an opaque background
    pg = b.new_page(viewport={'width': 512, 'height': 512})
    pg.set_content(f'''<html><body style="margin:0;background:#101317;display:grid;place-items:center;width:512px;height:512px">
      <div style="width:410px;height:410px">{svg.replace("<svg ", "<svg width=410 height=410 ")}</div></body></html>''')
    pg.screenshot(path=str(base / 'icon-maskable-512.png'))
    b.close()
print('icons written')
