// routes/files.rs — serving attachments and previews (ARCHITECTURE §6, §9).
//
// Thumbnails are rendered by the agent and served locally (Level 1): raster
// images by the Rust `image` crate, PDF/DXF/PSD via preview_worker (§4.4).
// One-time attachment tokens (Stage 4) are not implemented yet.

use std::collections::HashMap;

use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::json;

use crate::{thumbnails, AppState};

/// GET /files/attachment/{token} → binary file by a one-time token (Stage 4).
pub async fn attachment_by_token(Path(token): Path<String>) -> Response {
    (
        StatusCode::NOT_IMPLEMENTED,
        Json(json!({"error": "not_implemented", "token": token})),
    )
        .into_response()
}

/// GET /files/thumbnail?path=...&size=160 → JPEG (image/PDF/PSD) or SVG (DXF).
pub async fn thumbnail(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> Response {
    let Some(path) = q
        .get("path")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    else {
        return error_response(StatusCode::BAD_REQUEST, "Missing parameter 'path'");
    };
    let size = thumbnails::clamp_size(q.get("size").and_then(|s| s.parse::<u32>().ok()));

    match thumbnails::render(&state, &path, size).await {
        Ok(thumb) => {
            let mut response = thumb.bytes.into_response();
            let headers = response.headers_mut();
            headers.insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static(thumb.content_type),
            );
            headers.insert(
                header::CACHE_CONTROL,
                HeaderValue::from_static("private, max-age=60"),
            );
            response
        }
        Err(e) => error_response(StatusCode::NOT_FOUND, e.to_string()),
    }
}

fn error_response(status: StatusCode, message: impl Into<String>) -> Response {
    (status, Json(json!({"error": message.into()}))).into_response()
}
