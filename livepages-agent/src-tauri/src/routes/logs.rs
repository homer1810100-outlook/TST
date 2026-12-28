// routes/logs.rs — Log Center: the agent's log viewer window.
//
// Serves an HTML page (/logs) and a JSON API:
//   GET /logs/meta  → list of log files in the directory next to the application
//   GET /logs/read  → parsing + filtering + sorting + pagination of records
//
// Logs are written by tracing-appender with daily rotation to {log_dir}/agent.log.<date>.
// Filters: level (exact match), q (string search), hide (exclude substrings),
// order (asc/desc), page, per. The page and API share an origin — no CORS.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use axum::extract::{Query, State};
use axum::Json;
use serde_json::{json, Value};

use crate::AppState;

/// GET /logs → Log Center HTML page (native "Open Logs" tray window).
pub async fn page() -> axum::response::Html<&'static str> {
    axum::response::Html(include_str!("../../ui/logs.html"))
}

/// GET /logs/meta → {"dir": "...", "files": [{name, size, modified}]}
pub async fn logs_meta(State(state): State<AppState>) -> Json<Value> {
    let dir = state.log_dir;
    Json(json!({
        "dir": dir.to_string_lossy(),
        "files": list_log_files(&dir),
    }))
}

/// GET /logs/read?file=&level=&q=&hide=&order=&page=&per=
pub async fn logs_read(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> Json<Value> {
    let dir = state.log_dir;
    let requested = q.get("file").cloned().unwrap_or_default();

    let Some(path) = resolve_log_file(&dir, &requested) else {
        return Json(json!({ "ok": false, "error": "log file not found" }));
    };

    let text = std::fs::read_to_string(&path).unwrap_or_default();
    let mut records = parse_records(&text);

    // ── Filters ──────────────────────────────────────────────
    let selected_level = q.get("level").map(|s| s.as_str());
    let search = q.get("q").cloned().unwrap_or_default().trim().to_lowercase();
    let hide: Vec<String> = q
        .get("hide")
        .cloned()
        .unwrap_or_default()
        .split(',')
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty())
        .collect();

    records.retain(|r| {
        if !level_matches(&r.level, selected_level) {
            return false;
        }
        let low = r.raw.to_lowercase();
        if !search.is_empty() && !low.contains(&search) {
            return false;
        }
        if hide.iter().any(|h| low.contains(h)) {
            return false;
        }
        true
    });

    // ── Sorting ───────────────────────────────────────────
    let order = q.get("order").map(|s| s.as_str()).unwrap_or("desc");
    if order == "asc" {
        records.sort_by(|a, b| a.ts.cmp(&b.ts));
    } else {
        records.sort_by(|a, b| b.ts.cmp(&a.ts));
    }

    // ── Pagination ────────────────────────────────────────────
    let per = q
        .get("per")
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(200)
        .clamp(20, 1000);
    let total = records.len();
    let pages = if total == 0 { 1 } else { (total + per - 1) / per };
    let page = q
        .get("page")
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(1)
        .clamp(1, pages);
    let start = (page - 1) * per;

    let slice: Vec<Value> = records
        .into_iter()
        .skip(start)
        .take(per)
        .map(record_to_json)
        .collect();

    Json(json!({
        "ok": true,
        "file": path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
        "page": page,
        "per": per,
        "total": total,
        "pages": pages,
        "records": slice,
    }))
}

// ── Log line parsing ─────────────────────────────────────────

/// A single log record. `raw` may contain a continuation (multiline messages).
struct Rec {
    ts: String,
    level: String,
    raw: String,
}

fn record_to_json(r: Rec) -> Value {
    json!({
        "ts": r.ts,
        "level": r.level,
        "raw": r.raw,
        "json": extract_json(&r.raw),
    })
}

/// Parses the log text into records. Lines without a header are treated as continuations.
fn parse_records(text: &str) -> Vec<Rec> {
    let mut out: Vec<Rec> = Vec::new();
    for line in text.lines() {
        match parse_head(line) {
            Some((ts, level)) => out.push(Rec { ts, level, raw: line.to_string() }),
            None => {
                if let Some(last) = out.last_mut() {
                    last.raw.push('\n');
                    last.raw.push_str(line);
                } else if !line.trim().is_empty() {
                    out.push(Rec { ts: String::new(), level: String::new(), raw: line.to_string() });
                }
            }
        }
    }
    out
}

/// Extracts (timestamp, LEVEL) from the beginning of a line shaped like `2026-12-04T11:40:33.123Z  INFO target: msg`.
/// Returns None if the line does not start with an RFC3339 timestamp.
fn parse_head(line: &str) -> Option<(String, String)> {
    let mut it = line.split_whitespace();
    let ts = it.next()?;
    if ts.len() < 20 || ts.as_bytes().get(10) != Some(&b'T') {
        return None;
    }
    let level = it.next().unwrap_or("").to_string();
    Some((ts.to_string(), level))
}

/// Checks for an exact level match; an empty level / `all` does not filter records.
fn level_matches(actual: &str, selected: Option<&str>) -> bool {
    match selected.map(str::trim).unwrap_or("").to_ascii_uppercase().as_str() {
        "" | "ALL" => true,
        level => actual.eq_ignore_ascii_case(level),
    }
}

/// Tries to extract a JSON object from a log line and return its pretty version
/// (for the "show structure" mode). Returns None if there is no JSON.
fn extract_json(raw: &str) -> Option<String> {
    let start = raw.find('{')?;
    let end = raw.rfind('}')?;
    if end <= start {
        return None;
    }
    let value: Value = serde_json::from_str(&raw[start..=end]).ok()?;
    serde_json::to_string_pretty(&value).ok()
}

// ── File handling ──────────────────────────────────────────

/// List of log files (agent.log*), sorted by name in descending order
/// (the newest first, since the date in the suffix sorts lexicographically).
fn list_log_files(dir: &Path) -> Vec<Value> {
    let mut out = Vec::new();
    let Ok(rd) = std::fs::read_dir(dir) else {
        return out;
    };
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.starts_with("agent.log") {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        if !meta.is_file() {
            continue;
        }
        let modified = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        out.push(json!({ "name": name, "size": meta.len(), "modified": modified }));
    }
    out.sort_by(|a, b| b["name"].as_str().cmp(&a["name"].as_str()));
    out
}

/// Safely resolves a log file within the directory. Empty/invalid name → the newest.
fn resolve_log_file(dir: &Path, file: &str) -> Option<PathBuf> {
    if !file.is_empty()
        && !file.contains('/')
        && !file.contains('\\')
        && !file.contains("..")
    {
        let p = dir.join(file);
        if p.is_file() {
            return Some(p);
        }
    }
    let latest = list_log_files(dir).first()?.get("name")?.as_str()?.to_string();
    let p = dir.join(latest);
    p.is_file().then_some(p)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_all_supported_log_levels() {
        for level in ["TRACE", "DEBUG", "INFO", "WARN", "ERROR"] {
            let line = format!("2026-12-04T11:40:33.123Z {level} app::test: message");
            assert_eq!(parse_head(&line).map(|(_, parsed)| parsed), Some(level.to_string()));
        }
    }

    #[test]
    fn level_filter_matches_only_the_selected_level() {
        assert!(level_matches("TRACE", Some("TRACE")));
        assert!(level_matches("debug", Some("DEBUG")));
        assert!(!level_matches("INFO", Some("TRACE")));
        assert!(!level_matches("INFO", Some("DEBUG")));
        assert!(level_matches("INFO", Some("all")));
        assert!(level_matches("INFO", None));
    }
}
