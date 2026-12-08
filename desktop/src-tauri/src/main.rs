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
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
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

fn show_error(app: &AppHandle, title: &str, text: &str, detail: &str) {
    if let Some(window) = app.get_webview_window("main") {
        let js = format!(
            "window.showError({}, {}, {})",
            serde_json::to_string(title).unwrap(),
            serde_json::to_string(text).unwrap(),
            serde_json::to_string(detail).unwrap()
        );
        let _ = window.eval(&js);
        let _ = window.show();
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
    {
        let mut s = service.lock().unwrap();
        s.stdin = child.stdin.take();
        s.child = Some(child);
    }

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
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if let Some(link) = line.strip_prefix("AW_WINDOW ") {
                if let (Some(window), Ok(url)) = (app.get_webview_window("main"), Url::parse(link.trim())) {
                    let _ = window.navigate(url);
                    opened = true;
                }
            } else if let Some(json) = line.strip_prefix("AW_SERVICE ") {
                if let Ok(info) = serde_json::from_str::<ServiceInfo>(json) {
                    let app = app.clone();
                    thread::spawn(move || watch_attention(app, info));
                }
            } else {
                println!("[service] {line}");
            }
        }
        // Its output ended: the service is gone.
        let detail = errors.lock().unwrap().join("\n");
        if detail.contains("EADDRINUSE") {
            show_error(
                &app,
                "AgentWatch is already running",
                "It was started somewhere else, for example from a terminal. Stop it there (or run: aw stop), then open the app again.",
                "",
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
fn watch_attention(app: AppHandle, info: ServiceInfo) {
    let agent = ureq::AgentBuilder::new().timeout(Duration::from_secs(3)).build();
    let url = format!("{}api/attention", info.url);
    let mut last = 0u32;
    loop {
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
            let quit = MenuItem::with_id(app, "quit", "Quit AgentWatch", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &quit])?;
            TrayIconBuilder::with_id("main")
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip("AgentWatch")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => show_main(app),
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
            move |webview, payload| {
                // A reload of the page itself lands on the loading page or loses nothing; but if the
                // window comes back to the bundled loading page, ask for a fresh link.
                if payload.url().scheme() == "tauri" || payload.url().host_str() == Some("tauri.localhost") {
                    let _ = webview;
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
