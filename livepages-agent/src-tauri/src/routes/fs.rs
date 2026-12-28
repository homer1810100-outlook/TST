// routes/fs.rs — local filesystem operations (ARCHITECTURE §6, §9, Stage 3).
//
// The file manager tree and FS operations travel over the WS relay, but the
// file bytes are served locally here (127.0.0.1:8090) — the server never proxies
// them. Only a same-machine browser reaches these endpoints (Level 1, §9).
//
// All endpoints require the agent's local token (routes/auth.rs).

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use axum::body::Body;
use axum::extract::Query;
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::json;
use tokio::fs::File;
use tokio_util::io::ReaderStream;

use crate::fs_ops;

/// GET /fs/list?path=C:\Users\... → JSON directory listing (entries + parent).
pub async fn list(Query(q): Query<HashMap<String, String>>) -> Response {
    let Some(path) = path_param(&q) else {
        return error_response(StatusCode::BAD_REQUEST, "Missing parameter 'path'");
    };

    // Directory traversal is blocking I/O — keep it off the async runtime.
    match tokio::task::spawn_blocking(move || fs_ops::list_dir(&path)).await {
        Ok(Ok(value)) => Json(value).into_response(),
        Ok(Err(e)) => fs_error_response(&e.to_string()),
        Err(e) => error_response(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

/// GET /fs/download?path=...&inline=1 → binary file streamed from local disk.
pub async fn download(Query(q): Query<HashMap<String, String>>) -> Response {
    let Some(path) = path_param(&q) else {
        return error_response(StatusCode::BAD_REQUEST, "Missing parameter 'path'");
    };
    let inline = q
        .get("inline")
        .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));

    let file_path = PathBuf::from(&path);
    let meta = match tokio::fs::metadata(&file_path).await {
        Ok(meta) => meta,
        Err(_) => return error_response(StatusCode::NOT_FOUND, "File not found"),
    };
    if !meta.is_file() {
        return error_response(StatusCode::BAD_REQUEST, "Not a file");
    }

    let file = match File::open(&file_path).await {
        Ok(file) => file,
        Err(e) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    };

    let mut response = Body::from_stream(ReaderStream::new(file)).into_response();
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static(content_type(&file_path)),
    );
    headers.insert(header::CONTENT_LENGTH, HeaderValue::from(meta.len()));
    if let Ok(value) = HeaderValue::from_str(&content_disposition(&path, inline)) {
        headers.insert(header::CONTENT_DISPOSITION, value);
    }
    response
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/// GET /fs/open?path=... → reveals a folder (or selects a file) in the OS file
/// manager. Used by the native Mail window (`AgentMail.download`) so "open the
/// attachment" works locally without the server WS relay (ADR-09 §6 B / DQ5).
pub async fn open(Query(q): Query<HashMap<String, String>>) -> Response {
    let Some(path) = path_param(&q) else {
        return error_response(StatusCode::BAD_REQUEST, "Missing parameter 'path'");
    };

    // Spawning the OS file manager is blocking I/O — keep it off the async runtime.
    match tokio::task::spawn_blocking(move || fs_ops::open_folder(&path)).await {
        Ok(Ok(value)) => Json(value).into_response(),
        Ok(Err(e)) => fs_error_response(&e.to_string()),
        Err(e) => error_response(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

/// GET /fs/size?path=... → recursive size of a folder ({size, files}).
/// Used by Settings → Storage to show what the data folder holds before a move.
pub async fn size(Query(q): Query<HashMap<String, String>>) -> Response {
    let Some(path) = path_param(&q) else {
        return error_response(StatusCode::BAD_REQUEST, "Missing parameter 'path'");
    };

    // The recursive walk is blocking I/O — keep it off the async runtime.
    match tokio::task::spawn_blocking(move || fs_ops::dir_size(&path)).await {
        Ok(Ok(value)) => Json(value).into_response(),
        Ok(Err(e)) => fs_error_response(&e.to_string()),
        Err(e) => error_response(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

/// GET /fs/roots → the machine's drive roots (Windows drives, "/" elsewhere).
/// Used by the Settings window's folder picker to render the top of the tree.
pub async fn roots() -> Response {
    // Enumerating drives touches the filesystem — keep it off the async runtime.
    match tokio::task::spawn_blocking(fs_ops::roots).await {
        Ok(Ok(value)) => Json(value).into_response(),
        Ok(Err(e)) => fs_error_response(&e.to_string()),
        Err(e) => error_response(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()),
    }
}

/// Returns the required `path` query parameter.
fn path_param(q: &HashMap<String, String>) -> Option<String> {
    q.get("path").map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

fn error_response(status: StatusCode, message: impl Into<String>) -> Response {
    (status, Json(json!({"error": message.into()}))).into_response()
}

/// Maps an operation error to a 404 for "not found" and 400 otherwise.
fn fs_error_response(message: &str) -> Response {
    let status = if message.contains("not found") {
        StatusCode::NOT_FOUND
    } else {
        StatusCode::BAD_REQUEST
    };
    error_response(status, message)
}

/// Content-Disposition with both a plain (ASCII-safe) and an RFC 5987 (UTF-8) filename.
fn content_disposition(path: &str, inline: bool) -> String {
    let name = Path::new(path)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| "download".to_string());
    let kind = if inline { "inline" } else { "attachment" };
    format!(
        "{kind}; filename=\"{}\"; filename*=UTF-8''{}",
        ascii_fallback(&name),
        percent_encode(&name)
    )
}

/// Builds an ASCII-only fallback for the plain `filename` parameter. Non-ASCII
/// characters are replaced with `_`; clients that understand RFC 5987 use the
/// `filename*` parameter instead. `"`, `\` and control characters are stripped.
fn ascii_fallback(value: &str) -> String {
    let cleaned: String = value
        .chars()
        .map(|c| {
            if c.is_ascii() && !c.is_ascii_control() && c != '"' && c != '\\' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() {
        "download".to_string()
    } else {
        cleaned
    }
}

/// Percent-encodes everything except unreserved characters (for RFC 5987).
fn percent_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// Minimal extension → MIME map for locally served files.
fn content_type(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        "tif" | "tiff" => "image/tiff",
        "svg" => "image/svg+xml",
        "pdf" => "application/pdf",
        "txt" | "log" | "csv" => "text/plain; charset=utf-8",
        "json" => "application/json",
        "xml" => "application/xml",
        "dxf" => "image/vnd.dxf",
        "psd" => "image/vnd.adobe.photoshop",
        "zip" => "application/zip",
        "doc" => "application/msword",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xls" => "application/vnd.ms-excel",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn content_disposition_encodes_non_ascii_names() {
        let header = content_disposition("C:\\temp\\файл.pdf", false);
        assert!(header.starts_with("attachment;"));
        assert!(header.contains("filename*=UTF-8''"));
        assert!(!header.contains('ф'));
    }

    #[test]
    fn inline_flag_switches_disposition() {
        assert!(content_disposition("/tmp/a.png", true).starts_with("inline;"));
        assert!(content_disposition("/tmp/a.png", false).starts_with("attachment;"));
    }

    #[test]
    fn content_type_covers_common_and_unknown_extensions() {
        assert_eq!(content_type(Path::new("a.PNG")), "image/png");
        assert_eq!(content_type(Path::new("b.pdf")), "application/pdf");
        assert_eq!(content_type(Path::new("c.unknownext")), "application/octet-stream");
    }

    #[test]
    fn path_param_requires_a_non_empty_value() {
        let mut q = HashMap::new();
        assert!(path_param(&q).is_none());
        q.insert("path".to_string(), "  ".to_string());
        assert!(path_param(&q).is_none());
        q.insert("path".to_string(), "C:\\temp".to_string());
        assert_eq!(path_param(&q).as_deref(), Some("C:\\temp"));
    }
}
