//! Opt-in desktop transparency. Pixels behind the window stay with the OS
//! compositor. The app never captures another window, screen or wallpaper.
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager, State, Webview, WebviewWindow};

#[derive(Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
struct Stored {
    see_through: bool,
}

pub struct WindowEffectsState {
    file: PathBuf,
    supported: bool,
    on: Mutex<bool>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowEffects {
    /// The native window can show the desktop through transparent UI pixels.
    see_through: bool,
    /// This device's saved option, currently applied to its main window.
    on: bool,
}

/// Enable the alpha visual before Tao creates a main window. Other windows,
/// macOS and phones retain their ordinary, opaque configuration.
pub fn configure(context: &mut tauri::Context<tauri::Wry>) {
    #[cfg(any(target_os = "linux", windows))]
    if let Some(main) = context
        .config_mut()
        .app
        .windows
        .iter_mut()
        .find(|w| w.label == "main")
    {
        main.transparent = true;
    }
    let _ = context;
}

fn supported() -> bool {
    #[cfg(target_os = "linux")]
    {
        gdk::Screen::default().is_some_and(|s| s.rgba_visual().is_some() && s.is_composited())
    }
    #[cfg(windows)]
    {
        let version = windows_version::OsVersion::current();
        version.major >= 10 && version.build >= 22000
    }
    #[cfg(not(any(target_os = "linux", windows)))]
    false
}

fn apply(window: &WebviewWindow, on: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        use tauri::window::{Effect, EffectsBuilder};
        if on {
            // Windows 11's DWM implementation. No CPU blur, screenshots or
            // continuously refreshed wallpaper layer in the web view.
            let effect = if windows_version::OsVersion::current().build >= 22621 {
                Effect::Acrylic
            } else {
                Effect::Mica
            };
            window
                .set_effects(EffectsBuilder::new().effect(effect).build())
                .map_err(|e| e.to_string())?;
        } else {
            window
                .set_effects(None::<tauri::utils::config::WindowEffectsConfig>)
                .map_err(|e| e.to_string())?;
        }
    }
    // On GTK, this sets WebKitWebView's RGBA background too. The alpha visual
    // was selected before realization in configure, not changed at runtime.
    let color = if on {
        tauri::window::Color(0, 0, 0, 0)
    } else {
        tauri::window::Color(11, 11, 12, 255)
    };
    #[cfg(target_os = "linux")]
    crate::linux_window::see_through(on);
    window
        .set_background_color(Some(color))
        .map_err(|e| e.to_string())
}

pub fn setup(app: &AppHandle, dir: &Path) -> Result<(), String> {
    let file = dir.join("window-effects.json");
    let stored = std::fs::read(&file)
        .ok()
        .and_then(|b| serde_json::from_slice::<Stored>(&b).ok())
        .unwrap_or_default();
    let supported = supported();
    let on = supported && stored.see_through;
    if let Some(window) = app.get_webview_window("main") {
        apply(&window, on)?;
    }
    app.manage(WindowEffectsState {
        file,
        supported,
        on: Mutex::new(on),
    });
    Ok(())
}

fn from_the_app(webview: &Webview) -> Result<(), String> {
    if webview.window().label() == "main" && webview.url().is_ok_and(|url| crate::is_own_url(&url))
    {
        Ok(())
    } else {
        Err("Only the Tessera app itself can change its window effects.".into())
    }
}

fn info(state: &WindowEffectsState) -> WindowEffects {
    WindowEffects {
        see_through: state.supported,
        on: *state.on.lock(),
    }
}

#[tauri::command]
pub fn window_effects(
    webview: Webview,
    state: State<'_, WindowEffectsState>,
) -> Result<WindowEffects, String> {
    from_the_app(&webview)?;
    Ok(info(&state))
}

/// The page's theme, for what shows where the page isn't yet while the window grows. (Elsewhere the system draws that.)
#[cfg_attr(not(target_os = "linux"), allow(unused_variables))]
#[tauri::command]
pub fn page_ground(webview: Webview, light: bool) -> Result<(), String> {
    from_the_app(&webview)?;
    #[cfg(target_os = "linux")]
    crate::linux_window::set_ground(light);
    Ok(())
}

#[tauri::command]
pub fn set_see_through(
    app: AppHandle,
    webview: Webview,
    state: State<'_, WindowEffectsState>,
    on: bool,
) -> Result<WindowEffects, String> {
    from_the_app(&webview)?;
    if on && !state.supported {
        return Err("See through needs a compositing Linux desktop or Windows 11.".into());
    }
    let window = app
        .get_webview_window("main")
        .ok_or("The main window is not available.")?;
    let mut current = state.on.lock();
    apply(&window, on)?;
    let data = serde_json::to_vec_pretty(&Stored { see_through: on }).map_err(|e| e.to_string())?;
    if let Err(error) = crate::private_file::write(&state.file, &data) {
        let _ = apply(&window, *current);
        return Err(format!(
            "Couldn't save the window background option: {error}"
        ));
    }
    *current = on;
    Ok(WindowEffects {
        see_through: state.supported,
        on,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn background_is_opaque_until_explicitly_chosen() {
        assert!(!Stored::default().see_through);
        assert!(!serde_json::from_str::<Stored>("{}").unwrap().see_through);
        assert!(
            serde_json::from_str::<Stored>(r#"{"seeThrough":true}"#)
                .unwrap()
                .see_through
        );
    }

    #[test]
    fn capabilities_and_current_choice_are_separate() {
        let state = WindowEffectsState {
            file: PathBuf::new(),
            supported: true,
            on: Mutex::new(false),
        };
        assert_eq!(
            serde_json::to_value(info(&state)).unwrap(),
            serde_json::json!({"seeThrough":true,"on":false})
        );
    }
}
