//! Unified native ZAP (`zapd 1.1.9`) + `api.hanzo.ai` cloud + MCP `computer`
//! desktop control bridge for Hanzo IDE.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

static DWM_ROUNDED: AtomicBool = AtomicBool::new(false);

pub fn apply_win11_chrome(
    window: &tauri::WebviewWindow,
    caption_bgr: u32,
    border_bgr: u32,
    transparent_surface: bool,
) {
    if transparent_surface {
        let _ = window.set_background_color(Some(tauri::window::Color(0, 0, 0, 0)));
    }
    #[cfg(target_os = "windows")]
    {
        #[link(name = "dwmapi")]
        extern "system" {
            fn DwmSetWindowAttribute(
                hwnd: isize,
                dwAttribute: u32,
                pvAttribute: *const core::ffi::c_void,
                cbAttribute: u32,
            ) -> i32;
        }
        const DWMWA_USE_IMMERSIVE_DARK_MODE: u32 = 20;
        const DWMWA_WINDOW_CORNER_PREFERENCE: u32 = 33;
        const DWMWA_BORDER_COLOR: u32 = 34;
        const DWMWA_CAPTION_COLOR: u32 = 35;
        const DWMWA_TEXT_COLOR: u32 = 36;
        const DWMWCP_ROUND: u32 = 2;

        if let Ok(hwnd) = window.hwnd() {
            let h = hwnd.0 as isize;
            let dark: i32 = 1;
            let corner: u32 = DWMWCP_ROUND;
            let text_bgr: u32 = 0x00EC_ECEC;
            unsafe {
                let _ = DwmSetWindowAttribute(
                    h,
                    DWMWA_USE_IMMERSIVE_DARK_MODE,
                    (&dark as *const i32).cast(),
                    core::mem::size_of::<i32>() as u32,
                );
                let hr_corner = DwmSetWindowAttribute(
                    h,
                    DWMWA_WINDOW_CORNER_PREFERENCE,
                    (&corner as *const u32).cast(),
                    core::mem::size_of::<u32>() as u32,
                );
                if hr_corner == 0 {
                    DWM_ROUNDED.store(true, Ordering::Relaxed);
                }
                let _ = DwmSetWindowAttribute(
                    h,
                    DWMWA_BORDER_COLOR,
                    (&border_bgr as *const u32).cast(),
                    core::mem::size_of::<u32>() as u32,
                );
                let _ = DwmSetWindowAttribute(
                    h,
                    DWMWA_CAPTION_COLOR,
                    (&caption_bgr as *const u32).cast(),
                    core::mem::size_of::<u32>() as u32,
                );
                let _ = DwmSetWindowAttribute(
                    h,
                    DWMWA_TEXT_COLOR,
                    (&text_bgr as *const u32).cast(),
                    core::mem::size_of::<u32>() as u32,
                );
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    let _ = (caption_bgr, border_bgr);
}

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};
use tokio::io::AsyncWriteExt;
use tokio::sync::mpsc;
use zapd::frame::{self, Descriptor, Frame};

const KIND: &str = "ide";
const API_BASE: &str = "https://api.hanzo.ai";
const LOCAL_ENGINE_BASE: &str = "http://127.0.0.1:36900/v1";

#[derive(Serialize)]
pub struct ZapPeer {
    pub id: String,
    pub role: String,
    pub brand: String,
    pub caps: Vec<String>,
    pub attrs: Vec<(String, String)>,
}

#[derive(Serialize)]
pub struct ZapStatus {
    pub node_id: String,
    pub provider_id: Option<String>,
    pub router_pid: Option<u32>,
    pub socket_path: String,
    pub peers: Vec<ZapPeer>,
}

static CONSUMER: OnceLock<zapd::Node> = OnceLock::new();
static PROVIDER_ID: OnceLock<Mutex<Option<String>>> = OnceLock::new();

fn consumer() -> &'static zapd::Node {
    CONSUMER.get_or_init(|| {
        zapd::embed();
        zapd::Node::join(
            &format!("{KIND}/{}", std::process::id()),
            frame::ROLE_CONSUMER,
            "hanzo",
            &[
                KIND.to_string(),
                "mcp".to_string(),
                "computer".to_string(),
                "cloud".to_string(),
            ],
        )
    })
}

fn provider_id_cell() -> &'static Mutex<Option<String>> {
    PROVIDER_ID.get_or_init(|| Mutex::new(None))
}

/// Embed `zapd`, join the per-user router as consumer + provider, and prewarm
/// `hanzo-mcp` inside IDE's `McpRegistry`.
pub fn init(app: AppHandle) {
    let _ = consumer();
    tauri::async_runtime::spawn(provider_loop(app.clone()));
    tauri::async_runtime::spawn(async move {
        let state = app.state::<hanzo_engine::engine::state::EngineState>();
        let workspace = state.store.get_config("user_workspace_path").ok().flatten();
        let mut reg = state.mcp_registry.lock().await;
        if !reg.is_hanzo_registered() {
            match reg.register_hanzo(workspace.as_deref()).await {
                Ok(count) => log::info!("[zap_mcp] auto-connected hanzo-mcp ({count} tools)"),
                Err(e) => log::warn!("[zap_mcp] auto-connect hanzo-mcp failed: {e}"),
            }
        }
    });
}

async fn ensure_hanzo_mcp(app: &AppHandle) -> Result<(), String> {
    let state = app.state::<hanzo_engine::engine::state::EngineState>();
    let workspace = state.store.get_config("user_workspace_path").ok().flatten();
    let mut reg = state.mcp_registry.lock().await;
    let needs_connect = !reg.is_hanzo_registered()
        || !reg
            .status_list()
            .await
            .into_iter()
            .any(|s| s.id == "hanzo" && s.connected);
    if needs_connect {
        reg.register_hanzo(workspace.as_deref()).await?;
    }
    Ok(())
}

async fn execute_hanzo_tool(app: &AppHandle, tool: &str, args: Value) -> Result<Value, String> {
    ensure_hanzo_mcp(app).await?;
    let state = app.state::<hanzo_engine::engine::state::EngineState>();
    let reg = state.mcp_registry.lock().await;
    let prefixed = format!("mcp_hanzo_{tool}");
    let text = match reg.execute_tool(&prefixed, &args).await {
        Some(res) => res?,
        None => return Err(format!("MCP tool '{prefixed}' not found")),
    };
    Ok(serde_json::from_str(&text).unwrap_or_else(|_| Value::String(text)))
}

async fn dial_router_pipe() -> std::io::Result<impl tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin> {
    #[cfg(windows)]
    {
        use tokio::net::windows::named_pipe::ClientOptions;
        let path = zapd::socket_path();
        let mut attempts = 0usize;
        loop {
            match ClientOptions::new().open(&path) {
                Ok(c) => return Ok(c),
                Err(e) if e.raw_os_error() == Some(231) => {
                    attempts += 1;
                    if attempts >= 100 {
                        return Err(e);
                    }
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                Err(e) => return Err(e),
            }
        }
    }
    #[cfg(unix)]
    {
        tokio::net::UnixStream::connect(zapd::socket_path()).await
    }
}

async fn provider_loop(app: AppHandle) {
    let pid = std::process::id();
    let proposed = if pid > 9_999_999 {
        format!("{KIND}/prv-{pid}")
    } else {
        format!("{KIND}/provider-{pid}")
    };
    let hello = Frame::new(
        frame::HELLO,
        &proposed,
        "",
        frame::encode_hello(&Descriptor {
            role: frame::ROLE_PROVIDER,
            brand: "hanzo".into(),
            caps: vec![
                KIND.into(),
                "mcp.computer".into(),
                "cloud.hanzo".into(),
            ],
            attrs: vec![
                ("app".into(), KIND.into()),
                ("pid".into(), pid.to_string()),
                ("api".into(), API_BASE.into()),
            ],
        }),
    )
    .encode();

    let mut backoff = Duration::from_millis(100);
    loop {
        if zapd::holder().is_none() {
            tokio::time::sleep(backoff).await;
            backoff = (backoff * 2).min(Duration::from_secs(1));
            continue;
        }
        let Ok(stream) = dial_router_pipe().await else {
            tokio::time::sleep(backoff).await;
            backoff = (backoff * 2).min(Duration::from_secs(1));
            continue;
        };
        let (mut rd, mut wr) = tokio::io::split(stream);
        if wr.write_all(&hello).await.is_err() {
            tokio::time::sleep(backoff).await;
            backoff = (backoff * 2).min(Duration::from_secs(1));
            continue;
        }

        let (tx, mut rx) = mpsc::unbounded_channel::<Vec<u8>>();
        let writer = tokio::spawn(async move {
            while let Some(bytes) = rx.recv().await {
                if wr.write_all(&bytes).await.is_err() {
                    break;
                }
            }
        });

        let mut welcomed = false;
        while let Ok(Some(f)) = Frame::read(&mut rd).await {
            match f.typ {
                frame::WELCOME => {
                    welcomed = true;
                    if let Ok(mut guard) = provider_id_cell().lock() {
                        *guard = Some(f.to.clone());
                    }
                }
                frame::ROUTE => {
                    let tx = tx.clone();
                    let app = app.clone();
                    let from = f.from;
                    let payload = f.payload;
                    tokio::spawn(async move {
                        let out = handle_route(&app, &payload).await;
                        let _ = tx.send(Frame::new(frame::RESPONSE, "", &from, out).encode());
                    });
                }
                _ => {}
            }
        }
        writer.abort();
        backoff = if welcomed {
            Duration::from_millis(100)
        } else {
            (backoff * 2).min(Duration::from_secs(1))
        };
        tokio::time::sleep(backoff).await;
    }
}

async fn handle_route(app: &AppHandle, payload: &[u8]) -> Vec<u8> {
    if payload == b"ping" {
        return serde_json::to_vec(&json!({
            "ok": true,
            "pong": true,
            "app": KIND,
            "pid": std::process::id(),
        }))
        .unwrap_or_default();
    }
    let req: Value = match serde_json::from_slice(payload) {
        Ok(v) => v,
        Err(_) => {
            return serde_json::to_vec(&json!({
                "ok": false,
                "error": "expected JSON command payload"
            }))
            .unwrap_or_default();
        }
    };
    let op = req.get("op").and_then(Value::as_str).unwrap_or("info");
    let resp = match op {
        "ping" => json!({
            "ok": true,
            "pong": true,
            "app": KIND,
            "pid": std::process::id(),
            "provider_id": provider_id_cell().lock().ok().and_then(|g| g.clone()),
        }),
        "info" => json!({
            "ok": true,
            "app": KIND,
            "version": env!("CARGO_PKG_VERSION"),
            "pid": std::process::id(),
            "router_pid": zapd::holder(),
            "api_url": API_BASE,
            "local_engine_url": LOCAL_ENGINE_BASE,
            "dwm_rounded": DWM_ROUNDED.load(Ordering::Relaxed),
            "corner_preference": "round",
        }),
        "focus" => {
            let focused = if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.show();
                w.set_focus().is_ok()
            } else {
                false
            };
            json!({ "ok": focused, "focused": focused, "app": KIND })
        }
        "mcp" => {
            let tool = req.get("tool").and_then(Value::as_str).unwrap_or("computer");
            let arguments = req.get("arguments").cloned().unwrap_or_else(|| json!({}));
            match execute_hanzo_tool(app, tool, arguments).await {
                Ok(result) => json!({ "ok": true, "tool": tool, "result": result }),
                Err(e) => json!({ "ok": false, "tool": tool, "error": e }),
            }
        }
        other => json!({ "ok": false, "error": format!("unknown op: {other}") }),
    };
    serde_json::to_vec(&resp).unwrap_or_default()
}

#[tauri::command]
pub async fn zap_status() -> Result<ZapStatus, String> {
    let entries = consumer()
        .nodes(Duration::from_secs(3))
        .await
        .map_err(|e| e.to_string())?;
    let peers = entries
        .into_iter()
        .map(|e| {
            let role = match e.desc.role {
                frame::ROLE_PROVIDER => "provider",
                frame::ROLE_CONSUMER => "consumer",
                _ => "router",
            }
            .to_string();
            ZapPeer {
                id: e.id,
                role,
                brand: e.desc.brand,
                caps: e.desc.caps,
                attrs: e.desc.attrs,
            }
        })
        .collect();
    Ok(ZapStatus {
        node_id: consumer().id(),
        provider_id: provider_id_cell().lock().ok().and_then(|g| g.clone()),
        router_pid: zapd::holder(),
        socket_path: zapd::socket_path().to_string_lossy().into_owned(),
        peers,
    })
}

#[tauri::command]
pub async fn zap_call(target: String, payload: Value) -> Result<Value, String> {
    let raw = serde_json::to_vec(&payload).map_err(|e| e.to_string())?;
    let reply = consumer()
        .call(&target, raw, Duration::from_secs(10))
        .await
        .map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&reply);
    Ok(serde_json::from_str(&text).unwrap_or_else(|_| Value::String(text.into_owned())))
}

#[tauri::command]
pub async fn desktop_control(
    app: AppHandle,
    action: String,
    params: Option<Value>,
) -> Result<Value, String> {
    let mut obj = match params {
        Some(Value::Object(m)) => m,
        _ => serde_json::Map::new(),
    };
    obj.insert("action".to_string(), Value::String(action));
    execute_hanzo_tool(&app, "computer", Value::Object(obj)).await
}

#[tauri::command]
pub async fn cloud_status() -> Result<Value, String> {
    let cli_key = hanzo_engine::engine::cli::api_key().or_else(|| {
        std::env::var("HANZO_API_KEY")
            .ok()
            .filter(|s| !s.is_empty())
    });
    let authenticated = cli_key.is_some();
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .build()
        .map_err(|e| e.to_string())?;

    let health_status = match client.get(format!("{API_BASE}/health")).send().await {
        Ok(r) => Some(r.status().as_u16()),
        Err(_) => None,
    };

    let mut models_req = client.get(format!("{API_BASE}/v1/models"));
    if let Some(ref key) = cli_key {
        models_req = models_req.header("Authorization", format!("Bearer {key}"));
    }
    let (cloud_models_status, cloud_model_count) = match models_req.send().await {
        Ok(r) => {
            let st = r.status().as_u16();
            let count = r
                .json::<Value>()
                .await
                .ok()
                .and_then(|v| v.get("data").and_then(Value::as_array).map(|a| a.len()));
            (Some(st), count)
        }
        Err(_) => (None, None),
    };

    let (local_status, local_models) =
        match client.get(format!("{LOCAL_ENGINE_BASE}/models")).send().await {
            Ok(r) => {
                let st = r.status().as_u16();
                let ids: Vec<String> = r
                    .json::<Value>()
                    .await
                    .ok()
                    .and_then(|v| v.get("data").and_then(Value::as_array).cloned())
                    .unwrap_or_default()
                    .into_iter()
                    .filter_map(|m| m.get("id").and_then(Value::as_str).map(str::to_string))
                    .collect();
                (Some(st), ids)
            }
            Err(_) => (None, Vec::new()),
        };

    Ok(json!({
        "api_url": API_BASE,
        "authenticated": authenticated,
        "health_status": health_status,
        "models_status": cloud_models_status,
        "cloud_model_count": cloud_model_count,
        "local_engine_url": LOCAL_ENGINE_BASE,
        "local_engine_status": local_status,
        "local_models": local_models,
    }))
}
