// thumbnails.rs — thumbnail rendering (ARCHITECTURE §4.4, §6).
//
// Raster images (jpg/png/webp/…) are rendered by the Rust `image` crate.
// PDF/DXF/PSD are delegated to preview_worker (PDF/PSD → JPEG, DXF → SVG).
// Results are cached on disk so repeated requests do not re-render.

use std::collections::{hash_map::DefaultHasher, HashMap, VecDeque};
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use anyhow::{bail, Context, Result};
use serde_json::json;

use crate::{fs_ops, AppState};

/// A rendered thumbnail with its MIME type.
#[derive(Clone)]
pub struct Thumbnail {
    pub bytes: Vec<u8>,
    pub content_type: &'static str,
}

#[derive(Clone, Hash, Eq, PartialEq)]
struct RasterCacheKey {
    path: PathBuf,
    size: u32,
    file_size: u64,
    modified_ns: u128,
}

#[derive(Default)]
struct RasterMemoryCache {
    items: HashMap<RasterCacheKey, Thumbnail>,
    order: VecDeque<RasterCacheKey>,
    bytes: usize,
}

impl RasterMemoryCache {
    fn get(&mut self, key: &RasterCacheKey) -> Option<Thumbnail> {
        let thumbnail = self.items.get(key)?.clone();
        self.order.retain(|item| item != key);
        self.order.push_back(key.clone());
        Some(thumbnail)
    }

    fn insert(&mut self, key: RasterCacheKey, thumbnail: Thumbnail) {
        const MAX_ITEMS: usize = 384;
        const MAX_BYTES: usize = 32 * 1024 * 1024;
        let size = thumbnail.bytes.len();
        if size > MAX_BYTES {
            return;
        }

        if let Some(previous) = self.items.remove(&key) {
            self.bytes = self.bytes.saturating_sub(previous.bytes.len());
            self.order.retain(|item| item != &key);
        }
        while self.items.len() >= MAX_ITEMS || self.bytes + size > MAX_BYTES {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            if let Some(removed) = self.items.remove(&oldest) {
                self.bytes = self.bytes.saturating_sub(removed.bytes.len());
            }
        }

        self.bytes += size;
        self.order.push_back(key.clone());
        self.items.insert(key, thumbnail);
    }
}

fn raster_memory_cache() -> &'static Mutex<RasterMemoryCache> {
    static CACHE: OnceLock<Mutex<RasterMemoryCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(RasterMemoryCache::default()))
}

fn raster_cache_key(path: &Path, size: u32) -> Result<RasterCacheKey> {
    let metadata = std::fs::metadata(path)
        .with_context(|| format!("Cannot read image metadata: {}", path.display()))?;
    let modified_ns = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    Ok(RasterCacheKey {
        path: path.to_path_buf(),
        size,
        file_size: metadata.len(),
        modified_ns,
    })
}

/// Renders a thumbnail for `path` (image → JPEG, DXF → SVG).
/// Raster previews use a bounded in-memory cache keyed by file metadata + size.
pub async fn render(state: &AppState, path: &str, size: u32) -> Result<Thumbnail> {
    let size = size.clamp(16, 2048);
    let file = Path::new(path);
    if !file.is_file() {
        bail!("Not a file: {path}");
    }

    if fs_ops::is_image(file) {
        let key = raster_cache_key(file, size)?;
        if let Some(thumbnail) = raster_memory_cache()
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .get(&key)
        {
            return Ok(thumbnail);
        }

        let path = path.to_owned();
        let bytes = tokio::task::spawn_blocking(move || fs_ops::image_thumbnail(&path, size))
            .await
            .context("Raster thumbnail task failed")??;
        let thumbnail = Thumbnail {
            bytes,
            content_type: "image/jpeg",
        };
        raster_memory_cache()
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .insert(key, thumbnail.clone());
        return Ok(thumbnail);
    }

    match fs_ops::preview_kind(file) {
        Some(kind) => render_via_preview(state, path, size, &kind).await,
        None => bail!("No thumbnail available for: {path}"),
    }
}

/// Delegates PDF/PSD/DXF rendering to preview_worker and reads the cached file.
async fn render_via_preview(
    state: &AppState,
    path: &str,
    size: u32,
    kind: &str,
) -> Result<Thumbnail> {
    let (command_type, extension, content_type) = match kind {
        "pdf" => ("preview_pdf", "jpg", "image/jpeg"),
        "psd" => ("preview_psd", "jpg", "image/jpeg"),
        "dxf" => ("preview_dxf_svg", "svg", "image/svg+xml"),
        other => bail!("Unsupported preview kind: {other}"),
    };

    let cache_dir = cache_dir(&state.data_dir);
    std::fs::create_dir_all(&cache_dir)
        .with_context(|| format!("Cannot create thumb cache: {:?}", cache_dir))?;
    let cache_path = cache_dir.join(format!("{}.{}", cache_key(path, size), extension));
    let cache_path_str = cache_path.to_string_lossy().to_string();

    // Serve a fresh cached render without touching the worker.
    if let Ok(bytes) = std::fs::read(&cache_path) {
        if !bytes.is_empty() {
            return Ok(Thumbnail { bytes, content_type });
        }
    }

    let worker = {
        let cfg = state.config.lock().await;
        cfg.route_command(command_type).map(str::to_owned)
    };
    let Some(worker) = worker else {
        bail!("No worker route configured for '{command_type}'");
    };

    let command = json!({
        "type": command_type,
        "params": {"path": path, "size": size, "cache_path": cache_path_str},
    });
    let receiver = state.workers.dispatch(&worker, command).await?;
    let response = receiver
        .await
        .map_err(|_| anyhow::anyhow!("Worker '{worker}' closed the response channel"))?
        .map_err(|error| anyhow::anyhow!("{error}"))?;

    if response.get("success").and_then(serde_json::Value::as_bool) != Some(true) {
        let error = response
            .get("error")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("preview worker reported failure");
        bail!("{error}");
    }

    let bytes = std::fs::read(&cache_path)
        .with_context(|| format!("Preview worker did not write {}", cache_path_str))?;
    Ok(Thumbnail { bytes, content_type })
}

/// Stable cache key for a (path, size) pair.
fn cache_key(path: &str, size: u32) -> String {
    let mut hasher = DefaultHasher::new();
    path.hash(&mut hasher);
    size.hash(&mut hasher);
    format!("{:016x}", hasher.finish())
}

/// Default size for directory preview grids.
pub const DEFAULT_SIZE: u32 = 160;

/// Normalizes a requested thumbnail size (used by both HTTP and WS handlers).
pub fn clamp_size(size: Option<u32>) -> u32 {
    size.unwrap_or(DEFAULT_SIZE).clamp(16, 2048)
}

/// Cache directory path (kept for callers that need to expose it).
pub fn cache_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("thumb_cache")
}
