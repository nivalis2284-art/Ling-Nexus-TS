#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod backend;
mod update;

use backend::{Backend, BackendOutput, FolderReply, Message, read_diagnostics, read_message, wide};
use std::{
    ffi::OsStr,
    io::BufReader,
    ptr::{null, null_mut},
    sync::{
        Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
    time::Duration,
};
use tauri::{
    AppHandle, Manager, RunEvent, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent,
    menu::{Menu, MenuItem},
    path::BaseDirectory,
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    webview::{NewWindowResponse, PageLoadEvent},
};
use windows_sys::Win32::UI::{
    Shell::ShellExecuteW,
    WindowsAndMessaging::{MB_ICONERROR, MB_OK, MessageBoxW, SW_SHOWNORMAL},
};

const MAIN: &str = "main";
const STARTUP_ORIGIN: &str = "http://tauri.localhost";

#[derive(Default)]
struct Desktop {
    backend: Mutex<Option<Backend>>,
    origin: Mutex<Option<Url>>,
    safe_on_start: AtomicBool,
    shown: AtomicBool,
    exiting: AtomicBool,
}

impl Desktop {
    fn is_bound(&self, url: &Url) -> bool {
        self.origin
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|bound| bound.origin() == url.origin())
    }

    fn allows_navigation(&self, url: &Url) -> bool {
        match self.origin.lock().unwrap().as_ref() {
            Some(bound) => bound.origin() == url.origin(),
            None => {
                is_startup_origin(url)
                    && matches!(url.path(), "/" | "/index.html")
                    && url.query().is_none()
            }
        }
    }
}

fn main() {
    let app = tauri::Builder::default()
        .manage(Desktop::default())
        .plugin(tauri_plugin_single_instance::init(|app, args, _| {
            if args.iter().any(|arg| arg == "--default-ui") {
                open_safe_mode(app);
            } else {
                show_main(app);
            }
        }))
        .setup(setup)
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .build(tauri::generate_context!());
    match app {
        Ok(app) => app.run(|app, event| {
            if let RunEvent::ExitRequested {
                code: None, api, ..
            } = event
            {
                api.prevent_exit();
                shut_down(app, 0);
            }
        }),
        Err(error) => {
            show_error("无法打开 Ling Nexus", &format!("桌面窗口初始化失败：{error}"));
            std::process::exit(1);
        }
    }
}

fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let navigation = app.handle().clone();
    let popup = app.handle().clone();
    WebviewWindowBuilder::new(app, MAIN, WebviewUrl::App("index.html".into()))
        .title("Ling Nexus")
        .on_document_title_changed(|window, title| {
            if title == "Ling Nexus"
                || title.ends_with(" — Ling Nexus")
                || title == "Nexus"
                || title.ends_with(" — Nexus")
            {
                let _ = window.set_title(&title);
            }
        })
        .inner_size(1200.0, 820.0)
        .min_inner_size(480.0, 520.0)
        .center()
        .visible(false)
        .disable_drag_drop_handler()
        .enable_clipboard_access()
        .on_navigation(move |url| {
            if navigation.state::<Desktop>().allows_navigation(url) {
                true
            } else {
                open_external(url);
                false
            }
        })
        .on_new_window(move |url, _| {
            if popup.state::<Desktop>().is_bound(&url) {
                if let Some(window) = popup.get_webview_window(MAIN) {
                    let _ = window.navigate(url);
                }
            } else {
                open_external(&url);
            }
            NewWindowResponse::Deny
        })
        .on_page_load(|window, payload| {
            let state = window.state::<Desktop>();
            if payload.event() == PageLoadEvent::Finished
                && !state.exiting.load(Ordering::Acquire)
                && !state.shown.swap(true, Ordering::AcqRel)
            {
                let _ = window.show();
            }
        })
        .build()?;
    build_tray(app)?;

    let runtime = app.path().resolve("runtime", BaseDirectory::Resource)?;
    match Backend::start(&runtime, std::env::args_os().skip(1)) {
        Ok((backend, output)) => {
            app.state::<Desktop>()
                .backend
                .lock()
                .unwrap()
                .replace(backend);
            let handle = app.handle().clone();
            thread::spawn(move || read_backend(handle, output));
        }
        Err(error) => report_failure(app.handle(), format!("无法启动内置 Node.js 服务：{error}")),
    }
    Ok(())
}

fn build_tray(app: &tauri::App) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "显示主窗口", true, None::<&str>)?;
    let safe = MenuItem::with_id(app, "safe", "以安全模式打开默认界面", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出 Ling Nexus", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &safe, &quit])?;
    TrayIconBuilder::new()
        .icon(app.default_window_icon().expect("Nexus tray icon").clone())
        .tooltip("Ling Nexus · 关闭窗口后继续后台运行，右键菜单可退出")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => show_main(app),
            "safe" => open_safe_mode(app),
            "quit" => shut_down(app, 0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

fn show_main(app: &AppHandle) {
    if app.state::<Desktop>().exiting.load(Ordering::Acquire) {
        return;
    }
    if let Some(window) = app.get_webview_window(MAIN) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn open_safe_mode(app: &AppHandle) {
    let state = app.state::<Desktop>();
    if state.exiting.load(Ordering::Acquire) {
        return;
    }
    let origin = state.origin.lock().unwrap().clone();
    if let Some(origin) = origin {
        if let Some(window) = app.get_webview_window(MAIN) {
            let _ = window.navigate(origin.join("/?safe=1").expect("relative safe-mode URL"));
        }
    } else {
        state.safe_on_start.store(true, Ordering::Release);
    }
    show_main(app);
}

fn is_startup_origin(url: &Url) -> bool {
    url.origin().ascii_serialization() == STARTUP_ORIGIN
}

fn open_external(url: &Url) {
    if matches!(url.scheme(), "http" | "https" | "mailto") && !is_startup_origin(url) {
        let action = wide(OsStr::new("open"));
        let target = wide(OsStr::new(url.as_str()));
        unsafe {
            ShellExecuteW(
                null_mut(),
                action.as_ptr(),
                target.as_ptr(),
                null(),
                null(),
                SW_SHOWNORMAL,
            )
        };
    }
}

fn read_backend(app: AppHandle, output: BackendOutput) {
    let (diagnostics, startup_error) = mpsc::channel();
    thread::spawn(move || {
        let _ = diagnostics.send(read_diagnostics(output.diagnostics));
    });
    let mut control = BufReader::new(output.control);
    let mut ready = false;
    loop {
        let message = match read_message(&mut control) {
            Ok(Some(message)) => message,
            Ok(None) => break,
            Err(error) => {
                report_failure(&app, format!("无法读取本地服务消息：{error}"));
                return;
            }
        };
        match message {
            Message::Ready { login } => {
                let Some(login) = Url::parse(&login).ok().filter(|login| {
                    login.scheme() == "http"
                        && login.host_str() == Some("127.0.0.1")
                        && login.port().is_some()
                        && login.path() == "/login"
                }) else {
                    report_failure(&app, "本地服务返回了无效的登录地址。".into());
                    return;
                };
                ready = true;
                let origin = login.join("/").expect("local browsing origin");
                let handle = app.clone();
                let _ = app.run_on_main_thread(move || {
                    let state = handle.state::<Desktop>();
                    if state.exiting.load(Ordering::Acquire) {
                        return;
                    }
                    *state.origin.lock().unwrap() = Some(origin);
                    let mut login = login;
                    if state.safe_on_start.swap(false, Ordering::AcqRel) {
                        login.query_pairs_mut().append_pair("safe", "1");
                    }
                    if let Some(window) = handle.get_webview_window(MAIN) {
                        let _ = window.navigate(login);
                    }
                });
            }
            Message::InstallUpdate { path, sha256 } => {
                finish(&app, 0, Some((path, sha256)));
                return;
            }
            Message::PickFolder { id, initial } => pick_folder(&app, id, initial),
            Message::Failed { message } => {
                report_failure(&app, message);
                return;
            }
        }
    }
    if !app.state::<Desktop>().exiting.load(Ordering::Acquire) {
        if !ready {
            // The pipes close independently. Give the diagnostics reader time to report its prefix.
            if let Ok(error) = startup_error.recv_timeout(Duration::from_millis(200))
                && !error.is_empty()
            {
                report_failure(&app, format!("本地服务启动失败：{error}"));
                return;
            }
        }
        report_failure(&app, "本地服务已退出。请重新打开 Nexus。".into());
    }
}

fn pick_folder(app: &AppHandle, id: u64, initial: String) {
    let Some(window) = app.get_webview_window(MAIN) else {
        reply_folder(app, FolderReply { id, path: None });
        return;
    };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut dialog = rfd::AsyncFileDialog::new()
            .set_title("选择项目文件夹")
            .set_parent(&window);
        if !initial.is_empty() {
            dialog = dialog.set_directory(initial);
        }
        let path = dialog
            .pick_folder()
            .await
            .map(|folder| folder.path().to_string_lossy().into_owned());
        reply_folder(&app, FolderReply { id, path });
    });
}

fn reply_folder(app: &AppHandle, reply: FolderReply) {
    if let Some(backend) = app.state::<Desktop>().backend.lock().unwrap().as_mut() {
        let _ = backend.reply(reply);
    }
}

fn report_failure(app: &AppHandle, message: String) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if !handle.state::<Desktop>().exiting.load(Ordering::Acquire) {
            show_main(&handle);
            show_error("Ling Nexus 启动或运行失败", &message);
            shut_down(&handle, 1);
        }
    });
}

fn show_error(title: &str, message: &str) {
    let title = wide(OsStr::new(title));
    let message = wide(OsStr::new(message));
    unsafe {
        MessageBoxW(
            null_mut(),
            message.as_ptr(),
            title.as_ptr(),
            MB_OK | MB_ICONERROR,
        )
    };
}

fn shut_down(app: &AppHandle, exit_code: i32) {
    finish(app, exit_code, None);
}

fn finish(app: &AppHandle, exit_code: i32, update: Option<(String, String)>) {
    let state = app.state::<Desktop>();
    if state.exiting.swap(true, Ordering::AcqRel) {
        return;
    }
    if let Some(window) = app.get_webview_window(MAIN) {
        let _ = window.hide();
    }
    let backend = state.backend.lock().unwrap().take();
    let app = app.clone();
    thread::spawn(move || {
        let success = backend.map_or(update.is_none(), Backend::shutdown);
        if let Some((path, sha256)) = update {
            if !success {
                show_error("更新已停止", "本地服务未正常关闭，未启动安装程序。");
            } else if let Err(error) = update::launch(&path, &sha256) {
                show_error(
                    "更新已停止",
                    &format!("无法启动安装程序，请重新打开 Nexus：{error}"),
                );
                app.exit(1);
                return;
            }
        }
        app.exit(if success { exit_code } else { 1 });
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn startup_page_is_accessible_only_before_the_backend_binds() {
        let desktop = Desktop::default();
        let startup = Url::parse("http://tauri.localhost/").unwrap();
        let index = startup.join("index.html").unwrap();
        let workbench = Url::parse("http://127.0.0.1:9876/?safe=1").unwrap();
        let other_port = Url::parse("http://127.0.0.1:9877/").unwrap();
        assert!(desktop.allows_navigation(&startup));
        assert!(desktop.allows_navigation(&index));
        assert!(!desktop.allows_navigation(&startup.join("?unknown=1").unwrap()));
        assert!(!desktop.allows_navigation(&workbench));

        *desktop.origin.lock().unwrap() = Some(workbench.clone());
        assert!(!desktop.allows_navigation(&startup));
        assert!(!desktop.allows_navigation(&index));
        assert!(desktop.allows_navigation(&workbench));
        assert!(!desktop.allows_navigation(&other_port));
    }
}
