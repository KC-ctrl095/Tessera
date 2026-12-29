#!/usr/bin/env python3
"""Isolated WebKitGTK driver. Run only on a private display with throwaway XDG dirs."""
import gi, sys, json, pathlib, os
from urllib.parse import urlsplit

gi.require_version('Gtk', '3.0')
gi.require_version('WebKit2', '4.1')
from gi.repository import Gtk, WebKit2, GLib, Gdk

url, label, script, out, ablation = sys.argv[1:]
assert os.environ.get('PERF_PRIVATE_DISPLAY') == '1', 'explicit private display required'
root = pathlib.Path(os.environ['PERF_ROOT']).resolve()
assert root != pathlib.Path.home(), 'use a dedicated throwaway directory'
for key in ('XDG_RUNTIME_DIR', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'TMPDIR'):
    value = pathlib.Path(os.environ[key]).resolve()
    assert value.is_relative_to(root) and value != root, key + ' must be isolated'
assert pathlib.Path(os.environ['XDG_RUNTIME_DIR'], os.environ['WAYLAND_DISPLAY']).is_socket()
assert 'wayland-1' != os.environ['WAYLAND_DISPLAY'], 'never use the display somebody works at'
address = urlsplit(url)
assert address.scheme == 'http' and address.hostname in ('127.0.0.1', 'localhost') and address.port in range(18301, 18310), 'local mock only'
out = pathlib.Path(out); out.mkdir(parents=True, exist_ok=True)
manager = WebKit2.UserContentManager()
manager.register_script_message_handler('perf')
context = WebKit2.WebContext.new_ephemeral()
view = WebKit2.WebView(web_context=context, user_content_manager=manager)
view.get_settings().set_enable_write_console_messages_to_stdout(True)
policy = os.environ.get('PERF_ACCEL_POLICY', 'ondemand')
view.get_settings().set_hardware_acceleration_policy({'always': WebKit2.HardwareAccelerationPolicy.ALWAYS, 'never': WebKit2.HardwareAccelerationPolicy.NEVER, 'ondemand': WebKit2.HardwareAccelerationPolicy.ON_DEMAND}[policy])
print('renderer', os.environ.get('WEBKIT_DISABLE_DMABUF_RENDERER'), policy, flush=True)
window = Gtk.Window(); window.set_default_size(int(os.environ.get('WIDTH', '2560')), 1440); window.add(view)
if os.environ.get('PERF_TRANSPARENT') == '1':
    window.set_visual(window.get_screen().get_rgba_visual())
    window.set_app_paintable(True)
    view.set_background_color(Gdk.RGBA(0, 0, 0, 0))
window.connect('destroy', Gtk.main_quit)
failed = True

def evaluate(text):
    view.evaluate_javascript(text, -1, None, None, None, None, None)

def received(_, result):
    global failed
    msg = json.loads(result.get_js_value().to_string())
    if msg['type'] == 'shot':
        name = msg['name']
        def snap_done(v, r):
            try:
                v.get_snapshot_finish(r).write_to_png(str(out / f'{label}-{name}.png'))
                evaluate('window.__shotDone = true')
            except Exception as e:
                print('snapshot failed', e, flush=True); Gtk.main_quit()
        view.get_snapshot(WebKit2.SnapshotRegion.VISIBLE, WebKit2.SnapshotOptions.NONE, None, snap_done)
    elif msg['type'] == 'result':
        (out / f'{label}.json').write_text(json.dumps(msg['data'], indent=2))
        print('RESULT', label, json.dumps(msg['data']), flush=True)
        failed = False; Gtk.main_quit()
    else:
        print(label, json.dumps(msg), flush=True)
        if msg['type'] == 'error': Gtk.main_quit()

manager.connect('script-message-received::perf', received)
source = pathlib.Path(script).read_text()
def loaded(v, event):
    if event == WebKit2.LoadEvent.FINISHED:
        evaluate('window.__perfLabel=' + json.dumps(label) + ';window.__ablation=' + json.dumps(ablation) + ';' + source)
view.connect('load-changed', loaded)
window.show_all(); window.fullscreen(); view.load_uri(url)
GLib.timeout_add_seconds(240, lambda: (print('TIMEOUT', label, flush=True), Gtk.main_quit(), False)[-1])
Gtk.main()
view.destroy(); window.destroy()
sys.exit(1 if failed else 0)
