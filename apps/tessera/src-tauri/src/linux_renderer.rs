//! Keep accelerated WebKit painting, including on machines with an unused NVIDIA GPU.
//!
//! A Wayland protocol error can kill GTK itself, not just the web process. Try the
//! renderer in a separate, ephemeral GTK process before the app opens its profile.
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::{
    OnceLock,
    atomic::{AtomicBool, Ordering},
};
use std::time::{Duration, Instant};
use tauri::Manager;

const PROBE: &str = "--tessera-renderer-check";
const OVERRIDES: &[&str] = &[
    "WEBKIT_DISABLE_DMABUF_RENDERER",
    "WEBKIT_DMABUF_RENDERER_FORCE_SHM",
    "WEBKIT_DISABLE_COMPOSITING_MODE",
    "__NV_DISABLE_EXPLICIT_SYNC",
];
static FALLBACK_FILE: OnceLock<Option<(PathBuf, String)>> = OnceLock::new();
static RESTARTING: AtomicBool = AtomicBool::new(false);

// /proc identifies both the proprietary and open NVIDIA kernel modules.
fn nvidia_version(text: &str) -> Option<&str> {
    text.lines()
        .find(|line| line.starts_with("NVRM version:"))?
        .split_whitespace()
        .find(|word| {
            word.split('.').count() >= 2
                && word
                    .split('.')
                    .all(|n| !n.is_empty() && n.bytes().all(|c| c.is_ascii_digit()))
        })
}

fn modern_driver(version: &str) -> bool {
    version
        .split('.')
        .next()
        .and_then(|s| s.parse::<u32>().ok())
        .is_some_and(|major| major >= 560)
}

fn fallback_file(version: &str) -> Option<(PathBuf, String)> {
    let dir = std::env::var_os("TESSERA_APP_DATA")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("XDG_DATA_HOME")
                .map(PathBuf::from)
                .filter(|p| p.is_absolute())
                .or_else(|| std::env::var_os("HOME").map(|p| PathBuf::from(p).join(".local/share")))
                .map(|p| p.join("dev.tessera.app"))
        })?;
    let backend = if std::env::var_os("WAYLAND_DISPLAY").is_some() {
        "wayland"
    } else {
        "x11"
    };
    Some((
        dir.join("renderer-fallback"),
        format!("{version} {backend}"),
    ))
}

fn remembered_renderer(contents: &str, fingerprint: &str) -> Option<Renderer> {
    match contents
        .strip_prefix(fingerprint)?
        .strip_prefix('\n')?
        .trim()
    {
        "dmabuf" => Some(Renderer::Dmabuf),
        "shared" => Some(Renderer::SharedBuffers),
        "software" => Some(Renderer::Software),
        _ => None,
    }
}

fn remember(renderer: Renderer) {
    let Some(Some((file, fingerprint))) = FALLBACK_FILE.get() else {
        return;
    };
    let value = match renderer {
        Renderer::Dmabuf => "dmabuf",
        Renderer::SharedBuffers => "shared",
        Renderer::Software => "software",
    };
    let _ = crate::private_file::write(file, format!("{fingerprint}\n{value}\n").as_bytes());
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Renderer {
    Dmabuf,
    SharedBuffers,
    Software,
}

fn select_renderer(mut works: impl FnMut(Renderer) -> bool) -> Renderer {
    [Renderer::Dmabuf, Renderer::SharedBuffers]
        .into_iter()
        .find(|&renderer| works(renderer))
        .unwrap_or(Renderer::Software)
}

fn probe(renderer: Renderer) -> bool {
    use std::os::unix::process::CommandExt;
    let Ok(exe) = std::env::current_exe() else {
        return false;
    };
    let mut cmd = Command::new(exe);
    cmd.arg(PROBE)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0);
    if renderer == Renderer::SharedBuffers {
        cmd.env("WEBKIT_DMABUF_RENDERER_FORCE_SHM", "1");
    }
    let Ok(mut child) = cmd.spawn() else {
        return false;
    };
    let deadline = Instant::now() + Duration::from_secs(3);
    let success = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.success(),
            Err(_) => break false,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(10)),
            Ok(None) => break false,
        }
    };
    // Only this probe's new process group. Also reap WebKit children if GTK
    // exited on a protocol error or the renderer never produced a frame.
    // SAFETY: spawn created this process group and no other process joins it.
    unsafe { libc::kill(-(child.id() as i32), libc::SIGKILL) };
    let _ = child.wait();
    success
}

/// Called before Tauri, GTK or any app threads exist. Manual choices win.
pub fn prepare() {
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new(PROBE)) {
        std::process::exit(if smoke_test() { 0 } else { 1 });
    }
    if let Ok(pid) = std::env::var("TESSERA_RENDERER_WAIT_PID") {
        if let Ok(pid) = pid.parse::<u32>() {
            let deadline = Instant::now() + Duration::from_secs(10);
            while std::path::Path::new(&format!("/proc/{pid}")).exists() {
                if Instant::now() >= deadline {
                    std::process::exit(1);
                }
                std::thread::sleep(Duration::from_millis(20));
            }
        }
        // SAFETY: this is still before Tauri/GTK and all app threads.
        unsafe { std::env::remove_var("TESSERA_RENDERER_WAIT_PID") };
    }
    if OVERRIDES.iter().any(|key| std::env::var_os(key).is_some())
        || std::env::var("TESSERA_WEBKIT_DMABUF").is_ok_and(|v| v == "1")
    {
        return;
    }
    let Ok(driver) = std::fs::read_to_string("/proc/driver/nvidia/version") else {
        return;
    };
    let version = nvidia_version(&driver).unwrap_or("unknown");
    let state = FALLBACK_FILE.get_or_init(|| fallback_file(version));
    let saved = state.as_ref().and_then(|(file, fingerprint)| {
        remembered_renderer(&std::fs::read_to_string(file).ok()?, fingerprint)
    });
    // Old NVIDIA drivers lack the explicit-sync fixes. Modern ones keep the
    // normal GPU path unless it actually fails on this compositor.
    let renderer = saved.unwrap_or_else(|| {
        if !modern_driver(version) {
            Renderer::Software
        } else {
            select_renderer(probe)
        }
    });
    match renderer {
        // A passing check is remembered too: the probe window would otherwise
        // appear (and take a tile on tiling desktops) at every launch.
        Renderer::Dmabuf => {
            if saved.is_none() {
                remember(renderer);
            }
        }
        Renderer::SharedBuffers => {
            // Retain GPU painting/compositing if direct buffer import failed.
            // SAFETY: prepare runs before any other thread is started.
            unsafe { std::env::set_var("WEBKIT_DMABUF_RENDERER_FORCE_SHM", "1") };
            remember(renderer);
            eprintln!("Tessera: using accelerated shared buffers after the DMA-BUF check failed");
        }
        Renderer::Software => {
            // SAFETY: prepare runs before any other thread is started.
            unsafe { std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1") };
            if modern_driver(version) {
                remember(renderer);
            }
            eprintln!("Tessera: using the WebKitGTK compatibility renderer");
        }
    }
}

/// A late GPU-process crash can happen after the startup check. Relaunch once
/// with the compatibility path and remember it for this driver/backend. An
/// explicit user override disables automatic recovery too.
pub fn watch_crashes(w: &tauri::WebviewWindow) {
    let automatic = FALLBACK_FILE.get().is_some();
    if !automatic || std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_some() {
        return;
    }
    let app = w.app_handle().clone();
    let _ = w.with_webview(move |wv| {
        use webkit2gtk::WebViewExt;
        wv.inner().connect_web_process_terminated(move |_, reason| {
            if reason != webkit2gtk::WebProcessTerminationReason::Crashed {
                return;
            }
            if RESTARTING.swap(true, Ordering::SeqCst) {
                return;
            }
            let Ok(exe) = std::env::current_exe() else {
                return;
            };
            // The override in the new process prevents another relaunch.
            let mut cmd = Command::new(exe);
            cmd.args(std::env::args_os().skip(1))
                .env("WEBKIT_DISABLE_DMABUF_RENDERER", "1")
                .env_remove("WEBKIT_DMABUF_RENDERER_FORCE_SHM");
            remember(Renderer::Software);
            eprintln!("Tessera: WebKitGTK terminated, restarting with the compatibility renderer");
            // The new process waits for the old profile owner to exit.
            restart_compat(&app, cmd);
        });
    });
}

fn restart_compat(app: &tauri::AppHandle, mut command: Command) {
    // A child waits for the profile owner before opening GTK. No environment
    // mutation in this multithreaded process.
    command.env("TESSERA_RENDERER_WAIT_PID", std::process::id().to_string());
    if command.spawn().is_ok() {
        app.exit(0);
    }
}

fn smoke_test() -> bool {
    use gtk::prelude::*;
    use std::{cell::Cell, rc::Rc};
    use webkit2gtk::{UserContentManagerExt, WebViewExt};
    if gtk::init().is_err() {
        return false;
    }
    let success = Rc::new(Cell::new(false));
    let manager = webkit2gtk::UserContentManager::new();
    manager.register_script_message_handler("painted");
    let context = webkit2gtk::WebContext::builder()
        .website_data_manager(&webkit2gtk::WebsiteDataManager::new_ephemeral())
        .build();
    let view = webkit2gtk::WebView::builder()
        .web_context(&context)
        .user_content_manager(&manager)
        .build();
    let done = success.clone();
    manager.connect_script_message_received(Some("painted"), move |_, _| {
        done.set(true);
        gtk::main_quit();
    });
    view.connect_web_process_terminated(|_, _| gtk::main_quit());
    // A mapped surface exercises the actual compositor's buffer import and
    // explicit-sync protocol. It must not grab focus or appear in the taskbar.
    let window = gtk::Window::new(gtk::WindowType::Toplevel);
    window.set_default_size(32, 32);
    window.set_accept_focus(false);
    window.set_skip_taskbar_hint(true);
    window.set_skip_pager_hint(true);
    window.set_opacity(0.01);
    window.add(&view);
    view.load_html(
        r#"<!doctype html><style>
        body{margin:0;background:linear-gradient(90deg,#fff,#222)}
        div{width:32px;height:32px;backdrop-filter:blur(8px);background:#8884;will-change:transform}
        </style><div></div><script>
        let n=0;function frame(){document.querySelector('div').style.transform=`translateX(${n%3}px)`;
        if(++n===12)window.webkit.messageHandlers.painted.postMessage('ok');else requestAnimationFrame(frame)}
        requestAnimationFrame(frame);
        </script>"#,
        Some("about:blank"),
    );
    window.show_all();
    gtk::glib::timeout_add_local_once(Duration::from_millis(2200), gtk::main_quit);
    gtk::main();
    success.get()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_both_nvidia_kernel_module_flavours() {
        assert_eq!(
            nvidia_version(
                "NVRM version: NVIDIA UNIX Open Kernel Module for x86_64  615.71.09  Release Build\nGCC version: GCC 16.2.1"
            ),
            Some("615.71.09")
        );
        assert_eq!(
            nvidia_version("NVRM version: NVIDIA UNIX x86_64 Kernel Module  550.54.14  Mon Feb 12"),
            Some("550.54.14")
        );
        assert_eq!(nvidia_version("GCC version: 16.2.1"), None);
        assert_eq!(nvidia_version("NVRM version: unavailable"), None);
        assert!(!modern_driver("559.99"));
        assert!(modern_driver("560.0"));
        assert!(modern_driver("615.71.09"));
        assert!(!modern_driver("unknown"));
    }

    #[test]
    fn remembered_failure_is_scoped_to_driver_and_backend() {
        assert_eq!(
            remembered_renderer("615.71.09 wayland\nshared\n", "615.71.09 wayland"),
            Some(Renderer::SharedBuffers)
        );
        assert_eq!(
            remembered_renderer("615.71.09 wayland\nsoftware\n", "615.71.09 wayland"),
            Some(Renderer::Software)
        );
        // A passing check is remembered, so the probe runs once per driver.
        assert_eq!(
            remembered_renderer("615.71.09 wayland\ndmabuf\n", "615.71.09 wayland"),
            Some(Renderer::Dmabuf)
        );
        assert_eq!(
            remembered_renderer("615.71.09 wayland\nshared\n", "616.0 wayland"),
            None
        );
        assert_eq!(
            remembered_renderer("615.71.09 wayland\nshared\n", "615.71.09 x11"),
            None
        );
    }

    #[test]
    fn working_fast_path_does_not_try_fallbacks() {
        let mut tried = Vec::new();
        assert_eq!(
            select_renderer(|r| {
                tried.push(r);
                true
            }),
            Renderer::Dmabuf
        );
        assert_eq!(tried, [Renderer::Dmabuf]);
    }

    #[test]
    fn failed_import_keeps_accelerated_shared_buffers() {
        let mut tried = Vec::new();
        assert_eq!(
            select_renderer(|r| {
                tried.push(r);
                r == Renderer::SharedBuffers
            }),
            Renderer::SharedBuffers
        );
        assert_eq!(tried, [Renderer::Dmabuf, Renderer::SharedBuffers]);
    }

    #[test]
    fn both_failed_checks_select_software() {
        assert_eq!(select_renderer(|_| false), Renderer::Software);
    }
}
