//! What the app's windows draw under the page on Linux.
//!
//! tao (the window library) has a handler for every picture a window draws. It paints the background of a window that can be
//! see-through (GTK leaves that to the program), and it notes the picture in a queue, of which one note is taken out only
//! when something else happened to the window. The sign of a chat at work draws five pictures a second and nothing else
//! happens, so the queue grows for as long as the app is open. Nobody on Linux reads it. So the app paints that background
//! itself, and tao's handler goes.
//!
//! WebKitGTK draws the whole window for every picture, however little changed on the page. So a background is painted only
//! until the page covers it: the memory of a large window would be written twice, for nothing.

use std::cell::Cell;
use std::rc::Rc;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, Instant};

use gdk::cairo;
use gtk::glib;
use gtk::prelude::*;
use parking_lot::Mutex;

/// The colour under the page of the main window: red, green, blue and how much covers what is behind the window.
static UNDER: AtomicU32 = AtomicU32::new(0);
/// The ground of the page's theme, dark or light (`--grout` in styles/tokens.css): what shows where the page isn't yet.
static GROUND: AtomicU32 = AtomicU32::new(DARK);
const DARK: u32 = 0x0b0b_0cff;
const LIGHT: u32 = 0xebeb_ebff;
/// Since when it isn't known that the page covers its place in the window. `None`: it does.
static UNCOVERED: Mutex<Option<Instant>> = Mutex::new(None);
/// A page that is behind draws a picture or two in the size before.
const BEHIND: Duration = Duration::from_secs(1);
/// Lies under the page's last corner while it is looked whether the page is there. A page of this very green counts as not there.
const MARK: u32 = 0x00ff_00ff;

/// With a graphics card GTK makes a picture of the window's size in ordinary memory for every picture of the page, and lets it go again:
/// 30 MB on a wide screen. glibc maps the first of them on its own. From then on it takes them out of its heap, where it has to empty
/// each one, and where a small thing that comes to lie behind one keeps its room for good. Mapped on their own they are empty
/// already, nothing of them is touched where the page draws past them, and they are gone when they go. Called before any
/// thread is started. What the environment says about it wins.
pub fn map_pictures_on_their_own() {
    #[cfg(target_env = "gnu")]
    for (name, what, to) in [
        ("MALLOC_MMAP_THRESHOLD_", libc::M_MMAP_THRESHOLD, 1 << 20),
        ("MALLOC_TRIM_THRESHOLD_", libc::M_TRIM_THRESHOLD, 8 << 20),
    ] {
        if std::env::var_os(name).is_none() {
            // SAFETY: only sets the allocator's limits.
            unsafe { libc::mallopt(what, to) };
        }
    }
}

/// What is behind the window shows where the page doesn't cover it, or the page's ground.
pub fn see_through(on: bool) {
    let color = if on {
        0
    } else {
        GROUND.load(Ordering::Relaxed)
    };
    UNDER.store(color, Ordering::Relaxed);
    uncovered();
}

/// The page has its light or its dark theme now.
pub fn set_ground(light: bool) {
    GROUND.store(if light { LIGHT } else { DARK }, Ordering::Relaxed);
    if UNDER.load(Ordering::Relaxed) != 0 {
        see_through(false);
    }
}

/// The window or the page is another one: the page has to show again that it covers its place.
fn uncovered() {
    *UNCOVERED.lock() = Some(Instant::now());
}

/// The main window, whose background GTK doesn't paint. Called where GTK runs.
pub fn draw_background(window: &tauri::WebviewWindow) {
    if let Ok(gtk) = window.gtk_window() {
        take_over(&gtk, true);
    }
    let _ = window.with_webview(|view| {
        use webkit2gtk::WebViewExt;
        view.inner().connect_load_changed(|_, _| uncovered());
        view.inner()
            .connect_web_process_terminated(|_, _| uncovered());
    });
}

/// A window whose background GTK paints: only the notes go. Called where GTK runs.
pub fn draw_without_notes(window: &tauri::WebviewWindow) {
    if let Ok(gtk) = window.gtk_window() {
        take_over(&gtk, false);
    }
}

/// tao connects its handler once the window is there, so it is looked for when the first picture is drawn: everybody who
/// listens to the pictures of this window by then goes (it is only tao).
fn take_over(window: &impl IsA<gtk::Window>, background: bool) {
    let first = Cell::new(true);
    window.as_ref().connect_draw(move |window, _| {
        if first.take() {
            let window = window.clone();
            glib::idle_add_local_once(move || {
                nobody_listens(&window, c"draw");
                if background {
                    paint_under(&window);
                }
            });
        }
        glib::Propagation::Proceed
    });
}

/// Takes away every handler of `signal` on `object`, and says how many there were.
fn nobody_listens(object: &impl IsA<glib::Object>, signal: &std::ffi::CStr) -> u32 {
    use glib::gobject_ffi::{
        G_SIGNAL_MATCH_ID, g_signal_handlers_disconnect_matched, g_signal_lookup,
    };
    use glib::translate::{IntoGlib, ToGlibPtr};
    let object = object.as_ref();
    // SAFETY: a live object on the thread it belongs to; the signal is looked up by the object's own type.
    unsafe {
        let id = g_signal_lookup(signal.as_ptr(), object.type_().into_glib());
        g_signal_handlers_disconnect_matched(
            object.to_glib_none().0,
            G_SIGNAL_MATCH_ID,
            id,
            0,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    }
}

/// From now on the background under the page is painted here, before the page draws, until the page covers it.
fn paint_under(window: &gtk::Window) {
    uncovered();
    window.connect_size_allocate(|window, _| {
        uncovered();
        say_what_shows(window);
    });
    window.connect_style_updated(say_what_shows);
    window.connect_map(|_| uncovered());
    // On a screen with other dots, and back from being minimised (X11 maps nothing anew then).
    window.connect_scale_factor_notify(|_| uncovered());
    window.connect_window_state_event(|_, event| {
        if event.changed_mask().contains(gdk::WindowState::ICONIFIED) {
            uncovered();
        }
        glib::Propagation::Proceed
    });
    let marked = Rc::new(Cell::new(false));
    let (marks, last) = (marked.clone(), Cell::new(None));
    window.connect_draw(move |window, picture| {
        let color = UNDER.load(Ordering::Relaxed);
        if last.replace(Some(color)) != Some(color) {
            say_what_shows(window);
        }
        // A picture begins see-through.
        if let Some(since) = *UNCOVERED.lock()
            && color as u8 != 0
        {
            let place = place(window);
            fill(picture, place, color);
            // (A picture of only a part of the window says nothing about the page's last corner.)
            let corner = last_corner(place);
            let whole = picture.in_clip(corner.0 + 0.5, corner.1 + 0.5) == Ok(true);
            if whole && since.elapsed() > BEHIND {
                fill(picture, corner, MARK);
                marks.set(true);
            }
        }
        glib::Propagation::Proceed
    });
    window.connect_local("draw", true, move |values| {
        if marked.take()
            && let Ok(window) = values[0].get::<gtk::Window>()
            && let Ok(picture) = values[1].get::<cairo::Context>()
            && covers(&window, &picture)
        {
            *UNCOVERED.lock() = None;
        }
        Some(false.to_value())
    });
}

/// GTK says of a window whose background it doesn't paint that everything behind it shows through (again with every new size and
/// style, so this comes after it). The desktop then draws all of that anew for every picture, blurred on some. Nothing shows
/// through unless the person chose so.
fn say_what_shows(window: &gtk::Window) {
    let opaque = (UNDER.load(Ordering::Relaxed) as u8 == 255).then(|| {
        let (x, y, w, h) = place(window);
        let page = cairo::RectangleInt::new(x as i32, y as i32, w as i32, h as i32);
        cairo::Region::create_rectangle(&page)
    });
    if let Some(window) = window.window() {
        window.set_opaque_region(opaque.as_ref());
    }
}

type Place = (f64, f64, f64, f64);

/// Where the page is in its window.
fn place(window: &gtk::Window) -> Place {
    let at = window
        .child()
        .map_or_else(|| window.allocation(), |page| page.allocation());
    (
        at.x().into(),
        at.y().into(),
        at.width().into(),
        at.height().into(),
    )
}

/// The page draws from the first corner on: one that is smaller than its place (still behind) isn't here yet.
fn last_corner((x, y, w, h): Place) -> Place {
    (x + w - 1.0, y + h - 1.0, 1.0, 1.0)
}

fn fill(picture: &cairo::Context, (x, y, w, h): Place, color: u32) {
    let [r, g, b, a] = color.to_be_bytes().map(|part| f64::from(part) / 255.0);
    picture.rectangle(x, y, w, h);
    picture.set_source_rgba(r, g, b, a);
    picture.set_operator(cairo::Operator::Source);
    let _ = picture.fill();
    picture.set_operator(cairo::Operator::Over);
}

/// Did the page draw over the mark? If not, the background comes there too.
fn covers(window: &gtk::Window, picture: &cairo::Context) -> bool {
    let corner = last_corner(place(window));
    if dot(picture, corner).is_some_and(|dot| dot != MARK.rotate_right(8)) {
        return true;
    }
    // The graphics card draws past this picture. GDK knows where it did: told that somebody goes on painting there, it empties
    // the place first.
    fill(picture, corner, UNDER.load(Ordering::Relaxed));
    if let Some(window) = window.window() {
        let _ = picture.save();
        picture.rectangle(corner.0, corner.1, corner.2, corner.3);
        picture.clip();
        window.mark_paint_from_clip(picture);
        let _ = picture.restore();
    }
    dot(picture, corner) == Some(0)
}

/// One dot of the picture: how much it covers, red, green, blue.
fn dot(picture: &cairo::Context, (x, y, ..): Place) -> Option<u32> {
    let mut dot = cairo::ImageSurface::create(cairo::Format::ARgb32, 1, 1).ok()?;
    let copy = cairo::Context::new(&dot).ok()?;
    copy.set_source_surface(picture.target(), -x, -y).ok()?;
    copy.source().set_filter(cairo::Filter::Nearest);
    copy.set_operator(cairo::Operator::Source);
    copy.paint().ok()?;
    drop(copy);
    Some(u32::from_ne_bytes(dot.data().ok()?[..4].try_into().ok()?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use gtk::gio;

    #[test]
    #[cfg(target_env = "gnu")]
    fn a_picture_is_mapped_on_its_own_every_time() {
        map_pictures_on_their_own();
        // Pages of memory this thread touched for the first time.
        let touched = || {
            // SAFETY: it only fills in the struct.
            unsafe {
                let mut used: libc::rusage = std::mem::zeroed();
                libc::getrusage(libc::RUSAGE_THREAD, &mut used);
                used.ru_minflt
            }
        };
        let before = touched();
        for _ in 0..20 {
            // Made and let go, and nothing drawn: 14 MB. glibc empties it from the second one on when it isn't mapped anew.
            let picture = cairo::ImageSurface::create(cairo::Format::ARgb32, 2560, 1384).unwrap();
            assert_eq!(picture.stride(), 2560 * 4);
        }
        assert!(touched() - before < 500);
        // SAFETY: as above.
        let heap = unsafe { libc::mallinfo2() };
        assert!(
            heap.fordblks < 14 << 20,
            "{} bytes free in the heap",
            heap.fordblks
        );
    }

    #[test]
    fn who_listened_hears_nothing_more_and_who_comes_later_does() {
        let action = gio::SimpleAction::new("draw", None);
        let heard = Rc::new(Cell::new(0));
        let listen = || {
            let heard = heard.clone();
            action.connect_activate(move |_, _| heard.set(heard.get() + 1));
        };
        listen();
        listen();
        action.activate(None);
        assert_eq!(heard.take(), 2);
        assert_eq!(nobody_listens(&action, c"activate"), 2);
        action.activate(None);
        assert_eq!(heard.get(), 0);
        listen();
        action.activate(None);
        assert_eq!(heard.get(), 1);
    }

    /// `TESSERA_TEST_DISPLAY=:7 cargo test -p tessera-app --lib -- --ignored a_window`, on a display of its own (Xvfb).
    #[test]
    #[ignore = "needs a display nobody looks at"]
    fn a_window_is_noted_once_and_has_a_background_until_the_page_covers_it() {
        let display = std::env::var("TESSERA_TEST_DISPLAY").expect("a display for tests");
        // SAFETY: this test is run alone, before GTK begins.
        unsafe {
            std::env::set_var("DISPLAY", display);
            std::env::set_var("GDK_BACKEND", "x11");
        }
        gtk::init().unwrap();
        let screen = gdk::Screen::default().unwrap();
        let see_through = screen
            .rgba_visual()
            .expect("windows that can be see-through");
        one_window(&screen.system_visual().unwrap(), 0xff00_0000);
        one_window(&see_through, 0);
    }

    /// `nothing`: a dot of a picture in which nobody drew anything.
    fn one_window(visual: &gdk::Visual, nothing: u32) {
        const PAGE: u32 = 0xff30_3030;
        const UNDER: u32 = 0xff0b_0b0c;
        let window = gtk::Window::new(gtk::WindowType::Toplevel);
        window.set_visual(Some(visual));
        window.set_app_paintable(true);
        window.set_default_size(80, 60);
        // A page that draws the left part of its place.
        let (page, part) = (gtk::DrawingArea::new(), Rc::new(Cell::new(0.0)));
        let drawn = part.clone();
        page.connect_draw(move |page, picture| {
            let (w, h) = (page.allocated_width(), page.allocated_height());
            let place = (0.0, 0.0, f64::from(w) * drawn.get(), h.into());
            fill(picture, place, PAGE.rotate_left(8));
            glib::Propagation::Proceed
        });
        window.add(&page);
        // As tao has it: a note for every picture.
        let notes = Rc::new(Cell::new(0));
        let noted = notes.clone();
        window.connect_draw(move |_, _| {
            noted.set(noted.get() + 1);
            glib::Propagation::Proceed
        });
        let go_on = || {
            for _ in 0..30 {
                gtk::main_iteration_do(false);
                std::thread::sleep(Duration::from_millis(1));
            }
        };
        take_over(&window, true);
        see_through(false);
        window.show_all();
        go_on();
        // The first and the last dot of a new picture.
        let ends = Rc::new(Cell::new((None, None)));
        let look = ends.clone();
        window.connect_local("draw", true, move |values| {
            let window = values[0].get::<gtk::Window>().unwrap();
            let picture = values[1].get::<cairo::Context>().unwrap();
            let place = place(&window);
            look.set((dot(&picture, place), dot(&picture, last_corner(place))));
            Some(false.to_value())
        });
        let draw = || {
            ends.set((None, None));
            window.queue_draw();
            go_on();
            ends.get()
        };
        let both = |color| (Some(color), Some(color));
        // What the desktop was told: where nothing shows through.
        let opaque = || {
            let (name, any) = (
                gdk::Atom::intern("_NET_WM_OPAQUE_REGION"),
                gdk::Atom::intern("CARDINAL"),
            );
            let (_, format, data) =
                gdk::property_get(&window.window().unwrap(), &name, &any, 0, 64, 0)?;
            assert_eq!(format, 32);
            // As X hands it over: a long for each number.
            let longs = data.as_chunks().0.iter();
            Some(longs.map(|b| usize::from_ne_bytes(*b)).collect::<Vec<_>>())
        };
        for _ in 0..50 {
            assert_eq!(draw(), both(UNDER));
        }
        assert_eq!(notes.get(), 1);
        assert_eq!(opaque().unwrap(), [0, 0, 80, 60]);
        // The page draws nothing yet, or is behind the window's new size.
        std::thread::sleep(BEHIND);
        assert_eq!(draw(), both(UNDER));
        part.set(0.5);
        assert_eq!(draw(), (Some(PAGE), Some(UNDER)));
        assert!(UNCOVERED.lock().is_some());
        // Only a part of the window is drawn anew (a button of the title bar): that says nothing about the page's last corner.
        window.queue_draw_area(0, 0, 10, 10);
        go_on();
        assert!(UNCOVERED.lock().is_some());
        assert_eq!(draw(), (Some(PAGE), Some(UNDER)));
        // It covers all of it: from the next picture on nothing is painted under it.
        part.set(1.0);
        assert_eq!(draw(), both(PAGE));
        assert!(UNCOVERED.lock().is_none());
        part.set(0.0);
        assert_eq!(draw(), both(nothing));
        // Another size, another colour, another page.
        window.resize(90, 70);
        go_on();
        assert_eq!(draw(), both(UNDER));
        assert_eq!(opaque().unwrap(), [0, 0, 90, 70]);
        window.reset_style();
        draw();
        assert_eq!(opaque().unwrap(), [0, 0, 90, 70]);
        let back = gdk::Event::new(gdk::EventType::WindowState);
        // SAFETY: an event of that kind; it keeps the window for as long as it lives.
        unsafe {
            use glib::translate::ToGlibPtr;
            let event: *const gdk::ffi::GdkEvent = back.to_glib_none().0;
            let event = event as *mut gdk::ffi::GdkEventWindowState;
            (*event).window = window.window().to_glib_full();
            (*event).changed_mask = gdk::ffi::GDK_WINDOW_STATE_ICONIFIED;
        }
        let again: [(&dyn Fn(), u32); 6] = [
            (&|| see_through(false), UNDER),
            (&uncovered, UNDER),
            (&|| window.notify("scale-factor"), UNDER),
            (&|| assert!(!window.event(&back)), UNDER),
            (&|| set_ground(true), 0xffeb_ebeb),
            (&|| set_ground(false), UNDER),
        ];
        for (again, ground) in again {
            *UNCOVERED.lock() = None;
            assert_eq!(draw(), both(nothing));
            again();
            assert_eq!(draw(), both(ground));
        }
        // See-through: what is behind the window shows where the page doesn't, whatever its theme.
        see_through(true);
        set_ground(true);
        assert_eq!(draw(), both(nothing));
        assert!(opaque().unwrap_or_default().is_empty());
        set_ground(false);

        // The graphics card draws past the picture (it has a surface of its own then, where nothing is nothing).
        see_through(false);
        window.remove(&page);
        let page = gtk::GLArea::new();
        page.connect_render(|_, _| glib::Propagation::Stop);
        window.add(&page);
        page.show();
        go_on();
        assert!(page.error().is_none(), "no GL here: {:?}", page.error());
        assert_eq!(draw(), both(UNDER));
        assert!(UNCOVERED.lock().is_some());
        std::thread::sleep(BEHIND);
        draw();
        assert!(UNCOVERED.lock().is_none());
        assert_eq!(draw(), both(0));
        // It is gone.
        window.remove(&page);
        uncovered();
        std::thread::sleep(BEHIND);
        assert_eq!(draw(), both(UNDER));
        assert!(UNCOVERED.lock().is_some());
        window.close();
        go_on();
    }
}
