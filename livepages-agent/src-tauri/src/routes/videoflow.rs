//! VideoFlow Slice 0: capabilities, path resolution and bounded media streaming.
use std::{
    collections::HashMap,
    path::PathBuf,
    time::{SystemTime, UNIX_EPOCH},
};

use axum::{
    body::Body,
    extract::{Path, Query, Request, State},
    http::{header, HeaderValue, Method, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
    Json,
};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::{
    fs::File,
    io::{AsyncReadExt, AsyncSeekExt},
    process::Command,
    sync::OnceCell,
    time::{timeout, Duration},
};
use tokio_util::io::ReaderStream;
use futures_util::StreamExt;
use tracing::{debug, error, info, warn};
use uuid::Uuid;

use crate::AppState;

mod embedded_frontend {
    include!(concat!(env!("OUT_DIR"), "/videoflow_frontend.rs"));
}

type HmacSha256 = Hmac<Sha256>;
const REF_TTL_SECS: u64 = 3600;
const TOKEN_TTL_SECS: u64 = 300;
const MAX_REFS: usize = 64;
const STREAM_BUFFER: usize = 256 * 1024;

#[derive(Clone)]
struct MediaRef { path: PathBuf, expires: u64, touched: u64 }
#[derive(Default)]
pub struct MediaRefs { entries: HashMap<String, MediaRef>, lru_clock: u64 }

fn touch(refs: &mut MediaRefs) -> u64 {
    refs.lru_clock = refs.lru_clock.wrapping_add(1);
    refs.lru_clock
}

fn evict_lru(refs: &mut MediaRefs) -> Option<String> {
    let oldest = refs.entries.iter().min_by_key(|(_, item)| item.touched).map(|(key, _)| key.clone())?;
    refs.entries.remove(&oldest);
    Some(oldest)
}

#[derive(Serialize)]
struct ErrorBody { success: bool, code: &'static str, error: String }
fn error(status: StatusCode, code: &'static str, message: impl Into<String>) -> Response {
    if status.is_server_error() {
        error!(component = "videoflow", http_status = status.as_u16(), code, "request failed");
    } else {
        warn!(component = "videoflow", http_status = status.as_u16(), code, "request rejected");
    }
    (status, Json(ErrorBody { success: false, code, error: message.into() })).into_response()
}
fn now() -> u64 { SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs() }

pub async fn host_guard(State(state): State<AppState>, req: Request, next: Next) -> Response {
    let host = req.headers().get(header::HOST).and_then(|v| v.to_str().ok()).unwrap_or_default();
    if !super::mail::is_allowed_host(host, state.http_port) {
        return error(StatusCode::FORBIDDEN, "forbidden", "Requests must use the local agent origin.");
    }
    next.run(req).await
}

/// Serves the existing stage-07 editor entry point with the local API token
/// injected into the page. The router applies the same Host guard as media.
pub async fn editor_index(State(state): State<AppState>) -> Response {
    let Some(html) = inject_editor_token(embedded_frontend::VIDEOFLOW_INDEX_HTML, state.local_api_token.as_str()) else {
        return error(StatusCode::INTERNAL_SERVER_ERROR, "editor_bundle_invalid", "The VideoFlow editor bundle is invalid.");
    };
    frontend_response(html, "text/html; charset=utf-8", "no-store")
}

/// Serves only files embedded from the stage-07 `js/` and `styles/` trees.
/// Looking up a fixed manifest (rather than joining paths) prevents traversal.
pub async fn editor_js_asset(Path(path): Path<String>) -> Response {
    editor_asset_response(&format!("js/{path}"))
}

pub async fn editor_styles_asset(Path(path): Path<String>) -> Response {
    editor_asset_response(&format!("styles/{path}"))
}

fn editor_asset_response(path: &str) -> Response {
    let Some((_, bytes)) = embedded_frontend::VIDEOFLOW_ASSETS
        .iter()
        .find(|(asset_path, _)| *asset_path == path)
    else {
        return error(StatusCode::NOT_FOUND, "editor_asset_not_found", "The VideoFlow editor asset was not found.");
    };
    let Some(content_type) = editor_asset_content_type(path) else {
        return error(StatusCode::NOT_FOUND, "editor_asset_not_found", "The VideoFlow editor asset was not found.");
    };
    frontend_response(bytes.to_vec(), content_type, "no-cache")
}

fn inject_editor_token(template: &[u8], token: &str) -> Option<Vec<u8>> {
    let html = std::str::from_utf8(template).ok()?;
    let closing_head = html.find("</head>")?;
    let token_json = serde_json::to_string(token).ok()?
        .replace('<', "\\u003c")
        .replace('>', "\\u003e")
        .replace('&', "\\u0026");
    let injection = format!(
        "  <script>window.__VF_TOKEN={token_json};</script>\n  <script>window.__VF_AGENT_ORIGIN=window.location.origin;</script>\n"
    );
    let mut rendered = String::with_capacity(html.len() + injection.len());
    rendered.push_str(&html[..closing_head]);
    rendered.push_str(&injection);
    rendered.push_str(&html[closing_head..]);
    Some(rendered.into_bytes())
}

fn editor_asset_content_type(path: &str) -> Option<&'static str> {
    match path.rsplit_once('.')?.1.to_ascii_lowercase().as_str() {
        "js" => Some("text/javascript; charset=utf-8"),
        "css" => Some("text/css; charset=utf-8"),
        _ => None,
    }
}

fn frontend_response(body: Vec<u8>, content_type: &'static str, cache_control: &'static str) -> Response {
    let mut response = Response::new(Body::from(body));
    *response.status_mut() = StatusCode::OK;
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static(cache_control));
    headers.insert("x-content-type-options", HeaderValue::from_static("nosniff"));
    response
}

#[derive(Clone, Serialize)]
struct EngineVersions { ffmpeg: String, ffprobe: String, present: bool }
static ENGINE_VERSIONS: OnceCell<EngineVersions> = OnceCell::const_new();

fn parse_version_banner(text: &str) -> Option<String> {
    let line = text.lines().next()?;
    let mut words = line.split_whitespace();
    words.find(|word| *word == "version")?;
    words.next().map(str::to_string)
}

async fn binary_version(binary: &'static str) -> String {
    let result = timeout(Duration::from_secs(2), async {
        Command::new(binary).arg("-version").kill_on_drop(true).output().await
    }).await;
    let Ok(Ok(output)) = result else { return "unavailable".into(); };
    if !output.status.success() { return "unavailable".into(); }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    parse_version_banner(&stdout).or_else(|| parse_version_banner(&stderr)).unwrap_or_else(|| "unknown".into())
}

async fn engine_versions() -> EngineVersions {
    let (ffmpeg, ffprobe) = tokio::join!(binary_version("ffmpeg"), binary_version("ffprobe"));
    let present = ffmpeg != "unavailable" && ffprobe != "unavailable";
    if present {
        info!(component = "videoflow", stage = "capabilities", ffmpeg = %ffmpeg, ffprobe = %ffprobe, outcome = "engine_found", "media engine versions detected");
    } else {
        warn!(component = "videoflow", stage = "capabilities", ffmpeg = %ffmpeg, ffprobe = %ffprobe, outcome = "engine_missing", "media engine not fully available");
    }
    EngineVersions { ffmpeg, ffprobe, present }
}

pub async fn capabilities() -> Json<Value> {
    let engine = ENGINE_VERSIONS.get_or_init(engine_versions).await.clone();
    debug!(component = "videoflow", stage = "capabilities", api_version = "1.0", engine_present = engine.present, "capabilities returned");
    Json(json!({
        "success": true, "api_version": "1.0", "min_editor_version": "0.1.0",
        "engine": engine,
        "features": ["media_stream", "range", "resolve"],
        "formats": { "import": ["mp4", "mov", "webm", "mkv", "avi"], "export": [] }
    }))
}

#[derive(Deserialize)]
pub struct ResolveRequest { path: String }
#[derive(Serialize)]
struct ResolveResponse { success: bool, r#ref: String, size: u64, mtime: u64, media_url: String, expires_in: u64 }

pub async fn resolve(State(state): State<AppState>, body: Result<Json<ResolveRequest>, axum::extract::rejection::JsonRejection>) -> Response {
    let Json(body) = match body {
        Ok(value) => value,
        Err(_) => return error(StatusCode::BAD_REQUEST, "path_absolute_required", "A JSON object with an absolute path is required."),
    };
    let path = PathBuf::from(&body.path);
    if !path.is_absolute() {
        return error(StatusCode::BAD_REQUEST, "path_absolute_required", "An absolute file path is required.");
    }
    let metadata = match tokio::fs::metadata(&path).await {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return error(StatusCode::NOT_FOUND, "path_not_found", "The file was not found."),
        Err(e) => { error!(component = "videoflow", stage = "resolve", error_kind = ?e.kind(), "file metadata lookup failed"); return error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", "Unable to read file metadata."); }
    };
    if !metadata.is_file() { return error(StatusCode::BAD_REQUEST, "path_not_regular_file", "The path is not a regular file."); }
    let mtime = metadata.modified().ok().and_then(|v| v.duration_since(UNIX_EPOCH).ok()).map(|v| v.as_secs()).unwrap_or(0);
    let t = now();
    let mut refs = state.vf_media.lock().await;
    refs.entries.retain(|_, item| item.expires > t);
    let existing = refs.entries.iter().find(|(_, item)| item.path == path).map(|(key, _)| key.clone());
    let reused = existing.is_some();
    let ref_id = existing.unwrap_or_else(|| format!("vfm_{}", base58(&Uuid::new_v4().as_bytes()[..])));
    refs.entries.remove(&ref_id);
    if refs.entries.len() >= MAX_REFS { evict_lru(&mut refs); }
    let touched = touch(&mut refs);
    refs.entries.insert(ref_id.clone(), MediaRef { path, expires: t + REF_TTL_SECS, touched });
    let exp = t + TOKEN_TTL_SECS;
    let token = make_token(state.local_api_token.as_bytes(), &ref_id, exp);
    info!(component = "videoflow", stage = "resolve", outcome = "ok", ref_id = %ref_id, size = metadata.len(), mtime, ref_reused = reused, expires_in = TOKEN_TTL_SECS, "media reference resolved");
    Json(ResolveResponse { success: true, r#ref: ref_id.clone(), size: metadata.len(), mtime,
        media_url: format!("/videoflow/v1/media/{ref_id}?token={token}"), expires_in: TOKEN_TTL_SECS }).into_response()
}

fn base58(bytes: &[u8]) -> String {
    const ALPHABET: &[u8] = b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    let mut digits = vec![0u8];
    for byte in bytes {
        let mut carry = *byte as u32;
        for d in &mut digits { carry += (*d as u32) << 8; *d = (carry % 58) as u8; carry /= 58; }
        while carry > 0 { digits.push((carry % 58) as u8); carry /= 58; }
    }
    let zeros = bytes.iter().take_while(|b| **b == 0).count();
    let mut out = String::with_capacity(bytes.len() * 2);
    out.extend(std::iter::repeat('1').take(zeros));
    for d in digits.iter().rev().skip_while(|&&d| d == 0) { out.push(ALPHABET[*d as usize] as char); }
    if out.is_empty() { out.push('1'); }
    // Contract fixes refs at 22 base58 characters; keep a deterministic width.
    while out.len() < 22 { out.insert(0, '1'); }
    out
}

fn valid_ref_id(ref_id: &str) -> bool {
    let Some(encoded) = ref_id.strip_prefix("vfm_") else { return false; };
    encoded.len() == 22
        && encoded.bytes().all(|byte| b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz".contains(&byte))
}

fn make_token(key: &[u8], ref_id: &str, exp: u64) -> String {
    let mut derivation = Sha256::new();
    derivation.update(b"VideoFlow local media signing key v1");
    derivation.update(key);
    let signing_key = derivation.finalize();
    let expiry = exp as u32; // Unix seconds fit in 32 bits until 2106; leaves a 96-bit MAC.
    let mut mac = HmacSha256::new_from_slice(&signing_key).expect("HMAC accepts any key length");
    mac.update(ref_id.as_bytes()); mac.update(&expiry.to_be_bytes());
    let bytes = mac.finalize().into_bytes();
    format!("vft_{expiry:08x}{}", hex(&bytes[..12]))
}
fn token_valid(key: &[u8], ref_id: &str, token: &str) -> Result<u64, &'static str> {
    let raw = token.strip_prefix("vft_").ok_or("media_token_invalid")?;
    if raw.len() != 32 { return Err("media_token_invalid"); }
    let exp = u32::from_str_radix(&raw[..8], 16).map_err(|_| "media_token_invalid")? as u64;
    if exp < now() { return Err("media_token_expired"); }
    let expected = make_token(key, ref_id, exp);
    if constant_eq(&expected, token) { Ok(exp) } else { Err("media_token_invalid") }
}
fn hex(bytes: &[u8]) -> String { bytes.iter().map(|b| format!("{b:02x}")).collect() }
fn constant_eq(a: &str, b: &str) -> bool {
    if a.len() != b.len() { return false; }
    a.bytes().zip(b.bytes()).fold(0u8, |acc, (x,y)| acc | (x ^ y)) == 0
}

pub async fn media(State(state): State<AppState>, Path(ref_id): Path<String>, Query(query): Query<HashMap<String, String>>, req: Request) -> Response {
    let is_head = req.method() == Method::HEAD;
    if !valid_ref_id(&ref_id) {
        return error(StatusCode::FORBIDDEN, "media_token_invalid", "The media reference or token is invalid.");
    }
    let key = state.local_api_token.as_bytes();
    let token = query.get("token").map(String::as_str).unwrap_or_default();
    if let Err(code) = token_valid(key, &ref_id, token) {
        warn!(component = "videoflow", stage = "token", ref_id = %ref_id, code, "media request authorization failed");
        return error(StatusCode::FORBIDDEN, code, if code == "media_token_expired" { "The media token has expired." } else { "The media token is invalid." });
    }
    let item = {
        let mut refs = state.vf_media.lock().await;
        let t = now();
        refs.entries.retain(|_, item| item.expires > t);
        let touched = touch(&mut refs);
        if let Some(item) = refs.entries.get_mut(&ref_id) { item.touched = touched; Some(item.clone()) } else { None }
    };
    let Some(item) = item else {
        warn!(component = "videoflow", stage = "ref_lookup", ref_id = %ref_id, code = "media_ref_unknown", "media reference not found in in-memory map");
        return error(StatusCode::NOT_FOUND, "media_ref_unknown", "The media reference is unknown or expired.");
    };
    let mut file = match File::open(&item.path).await {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return error(StatusCode::NOT_FOUND, "path_not_found", "The media file was not found."),
        Err(e) => { error!(component = "videoflow", stage = "open", ref_id = %ref_id, error_kind = ?e.kind(), "media file open failed"); return error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", "Unable to open media file."); }
    };
    let metadata = match file.metadata().await { Ok(m) => m, Err(e) => { error!(component = "videoflow", stage = "metadata", ref_id = %ref_id, error_kind = ?e.kind(), "opened media metadata failed"); return error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", "Unable to read media metadata."); } };
    if !metadata.is_file() { return error(StatusCode::BAD_REQUEST, "path_not_regular_file", "The media path is not a regular file."); }
    let size = metadata.len();
    let mtime = metadata.modified().ok().and_then(|v| v.duration_since(UNIX_EPOCH).ok()).map(|v| v.as_secs()).unwrap_or(0);
    let etag = format!("\"{ref_id}-{size}-{mtime}\"");
    let headers = req.headers();
    let range_header = headers.get(header::RANGE).and_then(|v| v.to_str().ok());
    let if_range_matches = headers.get(header::IF_RANGE).and_then(|v| v.to_str().ok()).map_or(true, |v| v == etag);
    if range_header.is_none() && headers.get(header::IF_NONE_MATCH).and_then(|v| v.to_str().ok()).is_some_and(|v| v.split(',').any(|tag| tag.trim() == etag || tag.trim() == "*")) {
        debug!(component = "videoflow", stage = "conditional", outcome = "not_modified", ref_id = %ref_id, http_status = StatusCode::NOT_MODIFIED.as_u16(), "etag matched");
        return media_headers(StatusCode::NOT_MODIFIED, &ref_id, size, mtime, &item.path, None, true, Body::empty());
    }
    let range = if if_range_matches { range_header.and_then(|value| parse_range(value, size)) } else { None };
    if range_header.is_some() && if_range_matches && range.is_none() {
        warn!(component = "videoflow", stage = "range", outcome = "unsatisfiable", ref_id = %ref_id, size, "range header rejected with 416");
        let mut response = media_headers(StatusCode::RANGE_NOT_SATISFIABLE, &ref_id, size, mtime, &item.path, None, true, Body::empty());
        response.headers_mut().insert(header::CONTENT_RANGE, HeaderValue::from_str(&format!("bytes */{size}")).unwrap());
        response.headers_mut().remove(header::CONTENT_LENGTH);
        return response;
    }
    let (status, start, end) = if let Some((start, end)) = range { (StatusCode::PARTIAL_CONTENT, start, end) } else if size == 0 { (StatusCode::OK, 0, 0) } else { (StatusCode::OK, 0, size - 1) };
    if start > 0 { if let Err(e) = file.seek(std::io::SeekFrom::Start(start)).await { error!(component = "videoflow", stage = "seek", ref_id = %ref_id, offset = start, error_kind = ?e.kind(), "media file seek failed"); return error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", "Unable to seek media file."); } }
    let len = if size == 0 { 0 } else { end - start + 1 };
    debug!(component = "videoflow", stage = "stream", outcome = "response", ref_id = %ref_id, method = %req.method(), http_status = status.as_u16(), content_length = len, bytes_expected = if is_head { 0 } else { len }, range_requested = range_header.is_some(), "media response prepared");
    let content_range = (status == StatusCode::PARTIAL_CONTENT).then_some((start, end));
    let mut response = media_headers(status, &ref_id, size, mtime, &item.path, content_range, is_head, if is_head || len == 0 { Body::empty() } else {
        let stream = ReaderStream::with_capacity(file.take(len), STREAM_BUFFER);
        let mut bytes_sent = 0u64;
        let stream_ref = ref_id.clone();
        let stream = stream.map(move |chunk| match chunk {
            Ok(bytes) => { bytes_sent += bytes.len() as u64; Ok(bytes) }
            Err(e) => { warn!(component = "videoflow", stage = "stream", ref_id = %stream_ref, bytes_sent, error_kind = ?e.kind(), "media stream interrupted"); Err(e) }
        });
        Body::from_stream(stream)
    });
    response.headers_mut().insert(header::CONTENT_LENGTH, HeaderValue::from_str(&len.to_string()).unwrap());
    response
}

fn parse_range(value: &str, size: u64) -> Option<(u64,u64)> {
    let spec = value.strip_prefix("bytes=")?;
    if spec.contains(',') || size == 0 { return None; }
    let (a,b) = spec.split_once('-')?;
    if a.is_empty() {
        let suffix = b.parse::<u64>().ok()?;
        if suffix == 0 { return None; }
        let n = suffix.min(size); return Some((size - n, size - 1));
    }
    let start = a.parse::<u64>().ok()?;
    if start >= size { return None; }
    let end = if b.is_empty() { size - 1 } else { b.parse::<u64>().ok()?.min(size - 1) };
    (end >= start).then_some((start,end))
}
fn media_headers(status: StatusCode, ref_id: &str, size: u64, mtime: u64, path: &PathBuf, range: Option<(u64,u64)>, head: bool, body: Body) -> Response {
    let mut response = Response::new(body);
    *response.status_mut() = status;
    let h = response.headers_mut();
    h.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    h.insert(header::ETAG, HeaderValue::from_str(&format!("\"{ref_id}-{size}-{mtime}\"")).unwrap());
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("private, max-age=0"));
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type(path)));
    if let Some((a,b)) = range { h.insert(header::CONTENT_RANGE, HeaderValue::from_str(&format!("bytes {a}-{b}/{size}")).unwrap()); }
    if !head && status != StatusCode::NOT_MODIFIED && status != StatusCode::RANGE_NOT_SATISFIABLE {
        let length = range.map(|(a,b)| b-a+1).unwrap_or(size);
        h.insert(header::CONTENT_LENGTH, HeaderValue::from_str(&length.to_string()).unwrap());
    }
    response
}
fn content_type(path: &PathBuf) -> &'static str {
    match path.extension().and_then(|s| s.to_str()).unwrap_or("").to_ascii_lowercase().as_str() {
        "mp4" | "mov" => "video/mp4", "webm" => "video/webm", "mkv" => "video/x-matroska", "avi" => "video/x-msvideo", "mp3" => "audio/mpeg", _ => "application/octet-stream"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn editor_index_injects_token_before_head_and_sets_no_store() {
        let html = inject_editor_token(b"<html><head></head><body></body></html>", "abc123").unwrap();
        let html = String::from_utf8(html).unwrap();
        assert!(html.contains(r#"<script>window.__VF_TOKEN="abc123";</script>"#));
        assert!(html.find("window.__VF_TOKEN").unwrap() < html.find("</head>").unwrap());
        assert!(html.contains("<script>window.__VF_AGENT_ORIGIN=window.location.origin;</script>"));
        let response = frontend_response(html.into_bytes(), "text/html; charset=utf-8", "no-store");
        assert_eq!(response.headers().get(header::CACHE_CONTROL).unwrap(), "no-store");
    }

    #[test]
    fn editor_token_is_escaped_for_inline_script_context() {
        let html = inject_editor_token(b"<head></head>", "</script>&").unwrap();
        let html = String::from_utf8(html).unwrap();
        assert!(html.contains(r#"window.__VF_TOKEN="\u003c/script\u003e\u0026""#));
        assert!(!html.contains(r#"window.__VF_TOKEN="</script>""#));
    }

    #[test]
    fn embedded_frontend_comes_from_stage_seven_files_and_has_web_mime_types() {
        assert!(embedded_frontend::VIDEOFLOW_ASSETS.iter().any(|(path, _)| *path == "js/main.js"));
        assert!(embedded_frontend::VIDEOFLOW_ASSETS.iter().any(|(path, _)| *path == "styles/tokens.css"));
        assert!(std::str::from_utf8(embedded_frontend::VIDEOFLOW_INDEX_HTML).unwrap().contains("js/main.js"));
        assert_eq!(editor_asset_content_type("js/main.js"), Some("text/javascript; charset=utf-8"));
        assert_eq!(editor_asset_content_type("styles/layout.css"), Some("text/css; charset=utf-8"));
        assert_eq!(editor_asset_content_type("secret.json"), None);
        let asset = editor_asset_response("js/main.js");
        assert_eq!(asset.status(), StatusCode::OK);
        assert_eq!(asset.headers().get(header::CONTENT_TYPE).unwrap(), "text/javascript; charset=utf-8");
        let traversal = editor_asset_response("js/../../config.json");
        assert_eq!(traversal.status(), StatusCode::NOT_FOUND);
    }

    #[test] fn base58_is_22_characters_for_uuid() { assert_eq!(base58(&[7;16]).len(), 22); }
    #[test] fn ref_ids_are_fixed_width_base58_and_safe_to_log() {
        assert!(valid_ref_id(&format!("vfm_{}", "1aB3".repeat(5) + "1a")));
        assert!(!valid_ref_id("vfm_../path"));
        assert!(!valid_ref_id("vfm_123"));
    }
    #[test] fn lru_eviction_uses_access_order_not_wall_clock_seconds() {
        let mut refs = MediaRefs::default();
        let now = now();
        for (id, touched) in [("a", 1), ("b", 2), ("c", 3)] {
            refs.entries.insert(id.into(), MediaRef { path: PathBuf::from(id), expires: now + 100, touched });
        }
        refs.lru_clock = 3;
        let stamp = touch(&mut refs);
        refs.entries.get_mut("a").unwrap().touched = stamp;
        assert_eq!(evict_lru(&mut refs).as_deref(), Some("b"));
        assert!(refs.entries.contains_key("a"));
    }
    #[test] fn signed_token_is_bound_to_ref_and_expires() {
        let key=b"secret"; let token=make_token(key,"vfm_abc",now()+100);
        assert_eq!(token.len(),36); assert!(token_valid(key,"vfm_abc",&token).is_ok());
        assert_eq!(token_valid(key,"vfm_other",&token),Err("media_token_invalid"));
        assert_eq!(token_valid(key,"vfm_abc",&make_token(key,"vfm_abc",0)),Err("media_token_expired"));
        let mut tampered = token.clone();
        let last = tampered.pop().unwrap();
        tampered.push(if last == '0' { '1' } else { '0' });
        assert_eq!(token_valid(key,"vfm_abc",&tampered),Err("media_token_invalid"));
    }
    #[test] fn parses_ffmpeg_and_ffprobe_version_banner() {
        assert_eq!(parse_version_banner("ffmpeg version 7.1.1-full_build Copyright\n"), Some("7.1.1-full_build".into()));
        assert_eq!(parse_version_banner("ffprobe version 7.1.1 Copyright\n"), Some("7.1.1".into()));
        assert_eq!(parse_version_banner("unexpected output"), None);
    }
    #[test] fn ranges_include_open_and_suffix_forms() {
        assert_eq!(parse_range("bytes=10-",100),Some((10,99)));
        assert_eq!(parse_range("bytes=-10",100),Some((90,99)));
        assert_eq!(parse_range("bytes=100-",100),None);
        assert_eq!(parse_range("bytes=1-2,5-6",100),None);
    }
    #[test] fn content_range_is_only_emitted_for_partial_responses() {
        let path = PathBuf::from("sample.mp4");
        let full = media_headers(StatusCode::OK, "vfm_abc", 10, 1, &path, None, false, Body::empty());
        assert!(!full.headers().contains_key(header::CONTENT_RANGE));
        let partial = media_headers(StatusCode::PARTIAL_CONTENT, "vfm_abc", 10, 1, &path, Some((2, 4)), false, Body::empty());
        assert_eq!(partial.headers().get(header::CONTENT_RANGE).unwrap(), "bytes 2-4/10");
    }
}
