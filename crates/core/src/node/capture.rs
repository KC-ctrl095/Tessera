//! One picture from a Linux desktop session. Only the desktop action's
//! admission path calls this. No shell, saved file, or desktop bus is needed.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use base64::Engine;
use tessera_proto::{NodeImage, NodeResult};
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio_util::sync::CancellationToken;

use super::{
    desktop,
    exec::{self, Outcome},
};
use crate::tools::images;

fn program(name: &str) -> Result<PathBuf, String> {
    // Don't run a program supplied by an agent's working folder or PATH.
    crate::programs::installed(name).ok_or_else(|| {
        format!("taking a screenshot on this desktop needs {name} installed on this computer")
    })
}

fn x11_window(id: &str) -> Result<u32, String> {
    id.strip_prefix("0x")
        .map_or_else(|| id.parse::<u32>(), |hex| u32::from_str_radix(hex, 16))
        .ok()
        .filter(|&id| id != 0)
        .ok_or_else(|| "an X11 screenshot needs a window ID such as 0x200001".into())
}

async fn capture(
    session: desktop::Session,
    home: Option<&Path>,
    window: Option<&str>,
) -> Result<NodeImage, String> {
    let get = |key: &str| session.vars.iter().find(|(k, _)| k == key).map(|(_, v)| v);
    let (mut cmd, failed) = if get("WAYLAND_DISPLAY").is_some() {
        let mut cmd = Command::new(program("grim")?);
        cmd.args(["-s", "1", "-t", "jpeg", "-q", "80"]);
        if let Some(id) = window {
            if id.is_empty()
                || id.len() > 128
                || !id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_.:".contains(&b))
            {
                return Err(
                    "a Wayland window screenshot needs a foreign toplevel identifier".into(),
                );
            }
            cmd.args(["-T", id]);
        }
        cmd.arg("-");
        (
            cmd,
            if window.is_some() {
                "could not take a Wayland window screenshot; it needs grim with -T, a matching window identifier and compositor support"
            } else {
                "could not take a Wayland screenshot; this compositor must allow screencopy with grim"
            },
        )
    } else if let Some(display) =
        get("DISPLAY").filter(|_| get("XDG_SESSION_TYPE").is_none_or(|t| t != "wayland"))
    {
        let window = window.map(x11_window).transpose()?;
        let mut cmd = Command::new(program("ffmpeg")?);
        cmd.args([
            "-nostdin",
            "-loglevel",
            "error",
            "-f",
            "x11grab",
            "-draw_mouse",
            "0",
        ]);
        if let Some(id) = window {
            cmd.args(["-window_id", &id.to_string()]);
        }
        cmd.args([
            "-i",
            display,
            "-frames:v",
            "1",
            "-filter_threads",
            "1",
            "-vf",
            "scale=w='min(iw,2000)':h='min(ih,2000)':force_original_aspect_ratio=decrease",
            "-threads",
            "1",
            "-c:v",
            "mjpeg",
            "-q:v",
            "3",
            "-f",
            "image2pipe",
            "pipe:1",
        ]);
        (
            cmd,
            "could not take an X11 screenshot; check the display and window ID on that computer",
        )
    } else {
        return Err("no usable desktop session on this computer for a screenshot".into());
    };
    cmd.current_dir("/")
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    if let Some(wayland) = get("WAYLAND_DISPLAY") {
        cmd.env("WAYLAND_DISPLAY", wayland);
        if let Some(runtime) = get("XDG_RUNTIME_DIR") {
            cmd.env("XDG_RUNTIME_DIR", runtime);
        }
    } else {
        if let Some(display) = get("DISPLAY") {
            cmd.env("DISPLAY", display);
        }
        if let Some(auth) = get("XAUTHORITY") {
            cmd.env("XAUTHORITY", auth);
        }
        if let Some(home) = home {
            cmd.env("HOME", home);
        }
    }
    // Fixed screenshot helpers, not arbitrary commands, are the only host
    // programs launched here. Dropping the future kills the direct child.
    unsafe {
        cmd.pre_exec(|| {
            crate::tools::bash::yield_to_server();
            Ok(())
        });
    }
    let mut child = cmd.spawn().map_err(|_| failed.to_string())?;
    let mut bytes = Vec::new();
    child
        .stdout
        .take()
        .expect("piped stdout")
        .take((images::MAX_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| failed.to_string())?;
    if bytes.len() > images::MAX_BYTES {
        return Err("this desktop's screenshot is too large to show to the model".into());
    }
    if !child.wait().await.is_ok_and(|status| status.success()) {
        return Err(failed.into());
    }
    let mime = "image/jpeg";
    let (width, height) = images::size_for_mime(&bytes, mime)
        .map_err(|why| format!("the screenshot can't be shown: {why}"))?;
    Ok(NodeImage {
        mime: mime.into(),
        data: base64::engine::general_purpose::STANDARD.encode(bytes),
        width,
        height,
    })
}

pub(super) async fn run(
    home: Option<&Path>,
    window: Option<&str>,
    timeout: Duration,
    cancel: CancellationToken,
) -> Outcome {
    let work = async {
        let session = tokio::task::spawn_blocking(desktop::discover)
            .await
            .ok()
            .flatten()
            .ok_or("no signed-in desktop session was found on this computer")?;
        if cancel.is_cancelled() {
            return Err("stopped before the screenshot started".into());
        }
        capture(session, home, window).await
    };
    tokio::select! {
        biased;
        _ = cancel.cancelled() => Outcome::Cancelled(exec::failed("stopped before the screenshot finished")),
        _ = tokio::time::sleep(timeout.min(Duration::from_secs(15))) => Outcome::TimedOut(exec::failed("taking the screenshot ran out of time")),
        result = work => Outcome::Finished(match result {
            Ok(image) => NodeResult {
                output: format!("Screenshot taken of {} ({}×{}).", if window.is_some() { "the window" } else { "the desktop" }, image.width, image.height),
                ok: true,
                refused: false,
                image: Some(image),
                exit_code: None,
            },
            Err(why) => exec::failed(why),
        }),
    }
}
