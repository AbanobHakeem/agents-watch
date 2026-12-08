// AgentWatch as a desktop app: a window and a tray icon around the AgentWatch service.
//
// The app starts the service as its child process and talks to it over the child's own pipes:
// the service prints a one-time link to the page, which the window opens. The page's token is
// never written to disk or put on a command line, where other programs (agents included) could
// read it. Closing the window keeps AgentWatch running in the tray; Quit stops it, and with it
// the agents it started.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::Deserialize;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Manager, RunEvent, Url, WindowEvent};
use tauri_plugin_notification::NotificationExt;

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ServiceInfo {
    url: String,
    admin_token: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Attention {
    needs_you: u32,
    your_turn: u32,
}

#[derive(Default)]
struct Service {
    child: Option<Child>,
    stdin: Option<ChildStdin>,
    /// Counts starts, so a service stopped on purpose (to restart it) is not reported as a failure.
    generation: u64,
}

type Shared = Arc<Mutex<Service>>;

/// Node and the service's entry point: the copies bundled with the app, or the source checkout
/// while developing.
fn service_command(app: &AppHandle) -> (PathBuf, PathBuf) {
    let bundled = app.path().resource_dir().ok().map(|dir| dir.join("service"));
    let node_name = if cfg!(windows) { "node.exe" } else { "node" };
    let node = std::env::var_os("AW_NODE")
        .map(PathBuf::from)
        .or_else(|| bundled.as_ref().map(|dir| dir.join(node_name)).filter(|p| p.exists()))
        .unwrap_or_else(|| PathBuf::from(node_name));
    let script = bundled
        .as_ref()
        .map(|dir| dir.join("dist").join("main.js"))
        .filter(|p| p.exists())
        .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../src/main.ts"));
    (node, script)
}

fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// The app's own pages: tauri://localhost on Linux and macOS, http://tauri.localhost on Windows.
fn is_own_page(url: &Url) -> bool {
    url.scheme() == "tauri" || url.host_str() == Some("tauri.localhost")
}

fn show_error(app: &AppHandle, title: &str, text: &str, detail: &str) {
    let Some(window) = app.get_webview_window("main") else { return };
    let problem = serde_json::json!({ "title": title, "text": text, "detail": detail });
    if window.url().map(|u| is_own_page(&u)).unwrap_or(false) {
        let _ = window.eval(&format!("window.showError({0}.title, {0}.text, {0}.detail)", problem));
    } else {
        // It was showing AgentWatch: go back to the app's page, which shows the problem.
        let base = if cfg!(windows) { "http://tauri.localhost/" } else { "tauri://localhost/" };
        let mut url = Url::parse(base).unwrap().join("index.html").unwrap();
        url.set_fragment(Some(&format!("error={}", urlencode(&problem.to_string()))));
        let _ = window.navigate(url);
    }
    let _ = window.show();
}

fn urlencode(text: &str) -> String {
    text.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// Phones may connect only after you turn it on, in the tray menu. The choice is kept here.
fn phone_flag(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|dir| dir.join("allow-phones"))
}

fn phones_allowed(app: &AppHandle) -> bool {
    phone_flag(app).map(|f| f.exists()).unwrap_or(false)
}

fn set_phones_allowed(app: &AppHandle, on: bool) {
    let Some(flag) = phone_flag(app) else { return };
    if on {
        if let Some(dir) = flag.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let _ = std::fs::write(&flag, b"");
    } else {
        let _ = std::fs::remove_file(&flag);
    }
}

/// Ask the service for a new one-time link to the page, for example after the window was reloaded.
fn request_window(service: &Shared) {
    if let Some(stdin) = service.lock().unwrap().stdin.as_mut() {
        let _ = stdin.write_all(b"window\n");
        let _ = stdin.flush();
    }
}

fn start_service(app: &AppHandle, service: Shared) {
    let (node, script) = service_command(app);
    let mut command = Command::new(&node);
    command
        .arg(&script)
        .arg("--desktop")
        .args(if phones_allowed(app) { &["--phone"][..] } else { &[][..] })
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // no console window
    }
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(err) => {
            show_error(
                app,
                "AgentWatch could not start",
                "Node.js was not found. Install Node.js 22.18 or newer, or set AW_NODE to its path.",
                &format!("{}: {err}", node.display()),
            );
            return;
        }
    };
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let generation = {
        let mut s = service.lock().unwrap();
        s.stdin = child.stdin.take();
        s.child = Some(child);
        s.generation += 1;
        s.generation
    };

    // The last lines it wrote to stderr, to explain a failed start.
    let errors = Arc::new(Mutex::new(Vec::<String>::new()));
    {
        let errors = errors.clone();
        thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                eprintln!("[service] {line}");
                let mut list = errors.lock().unwrap();
                list.push(line);
                if list.len() > 30 {
                    list.remove(0);
                }
            }
        });
    }

    let app = app.clone();
    thread::spawn(move || {
        let mut opened = false;
        let mut watching = false;
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if let Some(link) = line.strip_prefix("AW_WINDOW ") {
                if let (Some(window), Ok(url)) = (app.get_webview_window("main"), Url::parse(link.trim())) {
                    let _ = window.navigate(url);
                    opened = true;
                }
            } else if let Some(json) = line.strip_prefix("AW_SERVICE ") {
                if let Ok(info) = serde_json::from_str::<ServiceInfo>(json) {
                    if !watching {
                        watching = true;
                        let (app, service) = (app.clone(), service.clone());
                        thread::spawn(move || watch_attention(app, info, service, generation));
                    }
                }
            } else {
                println!("[service] {line}");
            }
        }
        // Its output ended: the service is gone. Unless it was restarted on purpose, say so.
        if service.lock().unwrap().generation != generation {
            return;
        }
        let detail = errors.lock().unwrap().join("\n");
        if detail.contains("EADDRINUSE") {
            show_error(
                &app,
                "AgentWatch is already running",
                "It was started somewhere else, for example from a terminal. Stop it there (or run: aw stop), then open the app again.",
                "",
            );
        } else if detail.contains("Phone access could not start") {
            show_error(
                &app,
                "Phone access could not start",
                "Turn off \"Allow phones to connect\" in the tray menu, or fix the problem below and open the app again.",
                &detail,
            );
        } else if !opened {
            show_error(&app, "AgentWatch could not start", "The service stopped while starting.", &detail);
        } else {
            show_error(&app, "AgentWatch stopped", "The service ended. Open the app again to restart it.", &detail);
        }
    });
}

/// Keeps the tray and the window title up to date with how many agents need you, and notifies
/// when that number goes up.
fn watch_attention(app: AppHandle, info: ServiceInfo, service: Shared, generation: u64) {
    let agent = ureq::AgentBuilder::new().timeout(Duration::from_secs(3)).build();
    let url = format!("{}api/attention", info.url);
    let mut last = 0u32;
    // Until this service is stopped or replaced.
    while service.lock().unwrap().generation == generation {
        let reply = agent
            .get(&url)
            .set("Authorization", &format!("Bearer {}", info.admin_token))
            .call()
            .ok()
            .and_then(|r| r.into_json::<Attention>().ok());
        let Some(now) = reply else {
            thread::sleep(Duration::from_secs(5));
            continue;
        };
        let label = match (now.needs_you, now.your_turn) {
            (0, 0) => String::from("AgentWatch"),
            (0, t) => format!("AgentWatch: {t} waiting for your turn"),
            (n, 0) => format!("AgentWatch: {n} need you"),
            (n, t) => format!("AgentWatch: {n} need you, {t} waiting"),
        };
        if let Some(tray) = app.tray_by_id("main") {
            let _ = tray.set_tooltip(Some(&label));
            let _ = tray.set_title(if now.needs_you > 0 { Some(now.needs_you.to_string()) } else { None });
        }
        if let Some(window) = app.get_webview_window("main") {
            let title = if now.needs_you > 0 { format!("({}) AgentWatch", now.needs_you) } else { "AgentWatch".into() };
            let _ = window.set_title(&title);
        }
        if now.needs_you > last {
            let _ = app
                .notification()
                .builder()
                .title("An agent needs you")
                .body(if now.needs_you == 1 { "1 agent is asking a question or waiting for approval.".to_string() } else { format!("{} agents are asking or waiting for approval.", now.needs_you) })
                .show();
        }
        last = now.needs_you;
        thread::sleep(Duration::from_secs(3));
    }
}

/// Ends the service gently: closing its input tells it to shut down and stop its agents.
fn stop_service(service: &Shared) {
    let mut s = service.lock().unwrap();
    s.generation += 1;
    s.stdin.take();
    if let Some(mut child) = s.child.take() {
        let deadline = Instant::now() + Duration::from_secs(6);
        while Instant::now() < deadline {
            if let Ok(Some(_)) = child.try_wait() {
                return;
            }
            thread::sleep(Duration::from_millis(100));
        }
        let _ = child.kill();
        let _ = child.wait();
    }
}

fn main() {
    let service: Shared = Arc::default();
    let for_setup = service.clone();
    let for_exit = service.clone();

    let app = tauri::Builder::default()
        // Opening the app a second time shows the window that is already there.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| show_main(app)))
        .plugin(tauri_plugin_notification::init())
        .setup(move |app| {
            let handle = app.handle().clone();
            let open = MenuItem::with_id(app, "open", "Open AgentWatch", true, None::<&str>)?;
            let phones = CheckMenuItem::with_id(app, "phones", "Allow phones to connect", true, phones_allowed(&handle), None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit AgentWatch", true, None::<&str>)?;
            let line = PredefinedMenuItem::separator(app)?;
            let menu = Menu::with_items(app, &[&open, &phones, &line, &quit])?;
            let for_menu = for_setup.clone();
            TrayIconBuilder::with_id("main")
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip("AgentWatch")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(move |app, event| match event.id.as_ref() {
                    "open" => show_main(app),
                    "phones" => {
                        // Phone access is set when the service starts, so it restarts. Agents it
                        // started in its own terminals stop with it; others keep running.
                        set_phones_allowed(app, phones.is_checked().unwrap_or(false));
                        show_main(app);
                        let (app, service) = (app.clone(), for_menu.clone());
                        thread::spawn(move || {
                            stop_service(&service);
                            start_service(&app, service);
                        });
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                        show_main(tray.app_handle());
                    }
                })
                .build(app)?;
            start_service(&handle, for_setup.clone());
            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the window keeps AgentWatch and its agents running in the tray.
            if let WindowEvent::CloseRequested { api, .. } = event {
                let _ = window.hide();
                api.prevent_close();
            }
        })
        .on_page_load({
            let service = service.clone();
            move |_webview, payload| {
                // Back on the app's own page (not to show a problem): ask the service for a fresh link.
                let url = payload.url();
                if payload.event() == PageLoadEvent::Finished && is_own_page(url) && !url.fragment().unwrap_or("").starts_with("error=") {
                    request_window(&service);
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("could not build the AgentWatch app");

    app.run(move |_app, event| {
        if let RunEvent::Exit = event {
            stop_service(&for_exit);
        }
    });
}
