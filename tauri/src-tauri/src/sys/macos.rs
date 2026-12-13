use std::path::Path;
use std::process::Command;

pub type PlatformState = crate::sys::unix::UnixPlatformState;

/// 构造后端启动命令。
///
/// - 开发（`tauri dev`，debug 构建）：直接运行仓库 `.venv` 里的 Python 入口
/// - 发布：运行 `Resources/backend/Togobot-backend`
pub fn get_command(resource_dir: &Path, repo_root: &Path) -> Result<Command, String> {
    #[cfg(debug_assertions)]
    {
        let _ = resource_dir;
        let python = repo_root.join(".venv/bin/python3");
        let entry = repo_root.join("src/desktopEntry.py");
        if !python.exists() {
            return Err(format!("开发模式 Python 不存在: {:?}", python));
        }
        if !entry.exists() {
            return Err(format!("桌面后端入口不存在: {:?}", entry));
        }
        let mut command = Command::new(python);
        command.arg(entry).current_dir(repo_root);
        Ok(command)
    }

    #[cfg(not(debug_assertions))]
    {
        let _ = repo_root;
        let sidecar = resource_dir.join("backend/Togobot-backend");
        if !sidecar.exists() {
            return Err(format!("后端可执行文件不存在: {:?}", sidecar));
        }
        Ok(Command::new(sidecar))
    }
}

pub fn setup_command(cmd: &mut Command) -> PlatformState {
    crate::sys::unix::setup_command(cmd)
}

pub fn post_spawn(state: &mut PlatformState, child: &mut std::process::Child) {
    crate::sys::unix::post_spawn(state, child)
}

pub fn take_stdin(state: &mut PlatformState) -> Option<std::process::ChildStdin> {
    crate::sys::unix::take_stdin(state)
}

pub fn copy_to_clipboard(text: &str) {
    crate::sys::unix::copy_to_clipboard(text)
}

/// 读取 macOS 剪贴板中的图片（支持内存位图 / 截图以及 Finder 复制的图片文件）。
///
/// 返回 `(bytes, mime_type, file_name)`；剪贴板无图片时返回 `None`。
pub fn read_clipboard_image() -> Option<(Vec<u8>, String, String)> {
    let temp_path = std::env::temp_dir().join(format!("togobot_clip_{}.png", uuid::Uuid::new_v4()));
    let script = r#"
set outPath to system attribute "TOGO_CLIP_OUT"
try
    set imgData to the clipboard as «class PNGf»
    set f to open for access (POSIX file outPath) with write permission
    set eof of f to 0
    write imgData to f
    close access f
    return "png"
on error
    try
        set fileAlias to the clipboard as alias
        return POSIX path of fileAlias
    on error
        return ""
    end try
end try
"#;

    let output = Command::new("osascript")
        .arg("-e")
        .arg(script)
        .env("TOGO_CLIP_OUT", &temp_path)
        .output()
        .ok()?;

    if !output.status.success() {
        let _ = std::fs::remove_file(&temp_path);
        return None;
    }

    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if stdout == "png" {
        let bytes = std::fs::read(&temp_path).ok();
        let _ = std::fs::remove_file(&temp_path);
        return bytes
            .filter(|b| !b.is_empty())
            .map(|b| (b, "image/png".to_string(), "pasted.png".to_string()));
    }

    let _ = std::fs::remove_file(&temp_path);
    if stdout.is_empty() {
        return None;
    }

    let file_path = Path::new(&stdout);
    let ext = file_path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())?;
    let mime = match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        _ => return None,
    };

    let bytes = std::fs::read(file_path).ok()?;
    if bytes.is_empty() {
        return None;
    }
    let name = file_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("pasted.png")
        .to_string();

    Some((bytes, mime.to_string(), name))
}

pub fn set_dock_visibility(app: &tauri::AppHandle, visible: bool) {
    let policy = if visible {
        tauri::ActivationPolicy::Regular
    } else {
        tauri::ActivationPolicy::Accessory
    };

    if let Err(error) = app.set_activation_policy(policy) {
        crate::logger::log(
            "shell",
            format!("设置 Dock 可见性失败 (visible={}): {:?}", visible, error),
        );
    }
}

/// 处理平台特有事件；返回 true 表示事件已由平台层处理。
///
/// macOS 独有：点击 Dock 图标重新打开应用。
pub fn handle_run_event(app: &tauri::AppHandle, event: &tauri::RunEvent) -> bool {
    match event {
        tauri::RunEvent::Reopen {
            has_visible_windows, ..
        } => {
            if !*has_visible_windows {
                if crate::backend::is_ready() {
                    crate::show_main_window(app);
                } else if let Some(splash) = tauri::Manager::get_webview_window(app, "splashscreen") {
                    let _ = splash.show();
                    let _ = splash.set_focus();
                }
            }
            true
        }
        _ => false,
    }
}
