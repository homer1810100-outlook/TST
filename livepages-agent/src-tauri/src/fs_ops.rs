// fs_ops.rs — filesystem operations for the file manager (ARCHITECTURE §6).
//
// Handled directly in Rust (no Python worker) for everything except DXF/PSD/PDF
// previews, which are routed to preview_worker. The tree and FS operations travel
// over the WS relay; file bytes are served locally (127.0.0.1:8090, Level 1).

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::UNIX_EPOCH;

use anyhow::{bail, Context, Result};
use serde_json::{json, Value};

/// Image formats the Rust `image` crate can thumbnail directly.
const IMAGE_EXTENSIONS: [&str; 7] = ["jpg", "jpeg", "png", "webp", "bmp", "gif", "tif"];
/// Formats that require preview_worker (see §4.4).
const PREVIEW_EXTENSIONS: [&str; 3] = ["pdf", "dxf", "psd"];

/// Handles the pure-filesystem `file_operation` in Rust.
/// Returns the payload object (without the `success` field) or an error.
pub fn handle(operation: &str, params: &Value) -> Result<Value> {
    match operation {
        "get_roots" | "get_drives" => roots(),
        "get_directory" | "list" => list_dir(&str_param(params, "path")?),
        "create_folder" => create_folder(&str_param(params, "path")?),
        "delete_items" => delete_items(&str_list_param(params, "paths")?),
        "rename_item" => rename_item(
            &str_param(params, "path")?,
            &str_param(params, "new_name")?,
        ),
        "copy_items" => copy_items(
            &str_list_param(params, "paths")?,
            &str_param(params, "destination")?,
        ),
        "move_items" => move_items(
            &str_list_param(params, "paths")?,
            &str_param(params, "destination")?,
        ),
        "open_folder" => open_folder(&str_param(params, "path")?),
        other => bail!("Unsupported file operation: '{other}'"),
    }
}

/// Returns the drive roots of the machine (Windows drives, "/" elsewhere).
pub fn roots() -> Result<Value> {
    #[cfg(target_os = "windows")]
    let entries: Vec<Value> = {
        let mut list = Vec::new();
        for letter in b'A'..=b'Z' {
            let root = format!("{}:\\", letter as char);
            if Path::new(&root).exists() {
                list.push(entry(&PathBuf::from(&root)));
            }
        }
        list
    };
    #[cfg(not(target_os = "windows"))]
    let entries: Vec<Value> = vec![entry(Path::new("/"))];

    Ok(json!({"roots": entries}))
}

/// Lists a directory: entries + parent path for navigation.
pub fn list_dir(path: &str) -> Result<Value> {
    let dir = PathBuf::from(path);
    if !dir.exists() {
        bail!("Directory not found: {path}");
    }
    if !dir.is_dir() {
        bail!("Not a directory: {path}");
    }

    let mut entries = Vec::new();
    let read = fs::read_dir(&dir).with_context(|| format!("Cannot read directory: {path}"))?;
    for item in read {
        let item = match item {
            Ok(item) => item,
            Err(_) => continue,
        };
        entries.push(entry(&item.path()));
    }
    sort_entries(&mut entries);

    let canonical = fs::canonicalize(&dir).unwrap_or(dir.clone());
    let parent = canonical
        .parent()
        .map(|p| normalize_path(p))
        .filter(|p| !p.is_empty());

    Ok(json!({
        "path": normalize_path(&canonical),
        "parent": parent,
        "entries": entries,
    }))
}

/// Creates a new folder. `path` is the full path of the folder to create.
pub fn create_folder(path: &str) -> Result<Value> {
    let dir = PathBuf::from(path);
    if dir.exists() {
        bail!("Already exists: {path}");
    }
    fs::create_dir_all(&dir).with_context(|| format!("Cannot create folder: {path}"))?;
    Ok(json!({"path": normalize_path(&dir), "created": true}))
}

/// Deletes files and directories (directories recursively).
pub fn delete_items(paths: &[String]) -> Result<Value> {
    for path in paths {
        let target = PathBuf::from(path);
        if !target.exists() {
            bail!("Not found: {path}");
        }
        if target.is_dir() {
            fs::remove_dir_all(&target).with_context(|| format!("Cannot delete folder: {path}"))?;
        } else {
            fs::remove_file(&target).with_context(|| format!("Cannot delete file: {path}"))?;
        }
    }
    Ok(json!({"deleted": paths.len()}))
}

/// Renames an item within its parent directory.
pub fn rename_item(path: &str, new_name: &str) -> Result<Value> {
    let source = PathBuf::from(path);
    if !source.exists() {
        bail!("Not found: {path}");
    }
    if new_name.is_empty() || new_name.contains(['/', '\\']) {
        bail!("Invalid name: {new_name}");
    }
    ensure_unique_name(&source, new_name)?;

    let target = source
        .parent()
        .map(|p| p.join(new_name))
        .unwrap_or_else(|| PathBuf::from(new_name));
    if target.exists() {
        bail!("Already exists: {}", normalize_path(&target));
    }
    fs::rename(&source, &target).with_context(|| format!("Cannot rename: {path}"))?;
    Ok(json!({"path": normalize_path(&target)}))
}

/// Copies files/directories into the destination directory.
pub fn copy_items(paths: &[String], destination: &str) -> Result<Value> {
    let dst = PathBuf::from(destination);
    if !dst.is_dir() {
        bail!("Destination is not a directory: {destination}");
    }
    let mut copied = 0u32;
    for path in paths {
        let source = PathBuf::from(path);
        reject_copy_into_self(&source, &dst)?;
        let name = file_name(&source)?;
        let target = dst.join(&name);
        if target.exists() {
            bail!("Already exists: {}", normalize_path(&target));
        }
        copy_recursive(&source, &target)
            .with_context(|| format!("Cannot copy: {path}"))?;
        copied += 1;
    }
    Ok(json!({"copied": copied, "destination": normalize_path(&dst)}))
}

/// Moves files/directories into the destination directory.
pub fn move_items(paths: &[String], destination: &str) -> Result<Value> {
    let dst = PathBuf::from(destination);
    if !dst.is_dir() {
        bail!("Destination is not a directory: {destination}");
    }
    let mut moved = 0u32;
    for path in paths {
        let source = PathBuf::from(path);
        reject_copy_into_self(&source, &dst)?;
        let name = file_name(&source)?;
        let target = dst.join(&name);
        if target.exists() {
            bail!("Already exists: {}", normalize_path(&target));
        }
        match fs::rename(&source, &target) {
            Ok(()) => {}
            // Different volumes — fall back to copy + delete.
            Err(_) => {
                copy_recursive(&source, &target)
                    .with_context(|| format!("Cannot move: {path}"))?;
                if source.is_dir() {
                    fs::remove_dir_all(&source)?;
                } else {
                    fs::remove_file(&source)?;
                }
            }
        }
        moved += 1;
    }
    Ok(json!({"moved": moved, "destination": normalize_path(&dst)}))
}

/// Recursively sizes a folder: total bytes and file count. Used by the Settings
/// window's Storage section to show what the data folder holds before a move.
pub fn dir_size(path: &str) -> Result<Value> {
    let dir = PathBuf::from(path);
    if !dir.is_dir() {
        bail!("Directory not found: {path}");
    }
    let mut bytes = 0u64;
    let mut files = 0u64;
    dir_size_inner(&dir, &mut bytes, &mut files);
    Ok(json!({"path": normalize_path(&dir), "size": bytes, "files": files}))
}

/// Recursively accumulates the size and file count of `dir`.
fn dir_size_inner(dir: &Path, bytes: &mut u64, files: &mut u64) {
    let Ok(read) = fs::read_dir(dir) else {
        return;
    };
    for item in read.flatten() {
        let path = item.path();
        if path.is_dir() {
            dir_size_inner(&path, bytes, files);
        } else if let Ok(meta) = item.metadata() {
            *bytes += meta.len();
            *files += 1;
        }
    }
}

/// Copies the *contents* of `from` into `to` (created when missing), keeping the
/// folder structure and skipping files that already exist in `to`. Used for the
/// one-time data-folder migration (§9 T5). Returns the number of files copied.
pub fn copy_dir_contents(from: &Path, to: &Path) -> Result<u64> {
    if !from.is_dir() {
        bail!("Source folder not found: {}", normalize_path(from));
    }
    fs::create_dir_all(to)
        .with_context(|| format!("Cannot create folder: {}", normalize_path(to)))?;
    let mut copied = 0u64;
    copy_dir_contents_inner(from, to, &mut copied)?;
    Ok(copied)
}

fn copy_dir_contents_inner(from: &Path, to: &Path, copied: &mut u64) -> Result<()> {
    for item in fs::read_dir(from)
        .with_context(|| format!("Cannot read folder: {}", normalize_path(from)))?
    {
        let item = item?;
        let target = to.join(item.file_name());
        if item.path().is_dir() {
            fs::create_dir_all(&target)?;
            copy_dir_contents_inner(&item.path(), &target, copied)?;
        } else {
            // Never overwrite what the new folder already contains.
            if target.exists() {
                continue;
            }
            fs::copy(item.path(), &target)?;
            *copied += 1;
        }
    }
    Ok(())
}

/// Opens a folder in the OS file manager (or reveals a file).
pub fn open_folder(path: &str) -> Result<Value> {
    let target = PathBuf::from(path);
    if !target.exists() {
        bail!("Not found: {path}");
    }

    #[cfg(target_os = "windows")]
    {
        let mut cmd = Command::new("explorer");
        if target.is_dir() {
            cmd.arg(&target);
        } else {
            cmd.arg(format!("/select,{}", normalize_path(&target)));
        }
        cmd.spawn().context("Cannot open file manager")?;
    }
    #[cfg(target_os = "macos")]
    {
        let mut cmd = Command::new("open");
        if target.is_file() {
            cmd.arg("-R");
        }
        cmd.arg(&target).spawn().context("Cannot open Finder")?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Command::new("xdg-open")
            .arg(&target)
            .spawn()
            .context("Cannot open file manager")?;
    }

    Ok(json!({"opened": true}))
}

/// Builds a JPEG thumbnail for an image file using the `image` crate.
pub fn image_thumbnail(path: &str, size: u32) -> Result<Vec<u8>> {
    let size = size.clamp(16, 2048);
    let img = image::open(path).with_context(|| format!("Cannot open image: {path}"))?;
    let thumb = img.thumbnail(size, size);
    let mut buffer = Vec::new();
    thumb
        .to_rgb8()
        .write_to(
            &mut std::io::Cursor::new(&mut buffer),
            image::ImageOutputFormat::Jpeg(80),
        )
        .context("Cannot encode thumbnail")?;
    Ok(buffer)
}

/// Whether the file is a raster image that Rust can thumbnail directly.
pub fn is_image(path: &Path) -> bool {
    extension(path).map(|e| IMAGE_EXTENSIONS.contains(&e.as_str())).unwrap_or(false)
}

/// Preview kind for formats handled by preview_worker ("pdf" | "dxf" | "psd"), if any.
pub fn preview_kind(path: &Path) -> Option<String> {
    let ext = extension(path)?;
    PREVIEW_EXTENSIONS.contains(&ext.as_str()).then_some(ext)
}

/// Whether a thumbnail can be produced for this path (Rust image or preview_worker).
pub fn can_thumbnail(path: &Path) -> bool {
    is_image(path) || preview_kind(path).is_some()
}

// ── Internals ─────────────────────────────────────────────────────────────────

/// Builds a single directory entry JSON.
fn entry(path: &Path) -> Value {
    let meta = fs::symlink_metadata(path).ok();
    let is_dir = path.is_dir();
    let is_symlink = meta.as_ref().map(|m| m.file_type().is_symlink()).unwrap_or(false);
    let size = meta.as_ref().map(|m| m.len()).unwrap_or(0);
    let modified = meta
        .as_ref()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();

    let kind = if is_dir {
        "directory"
    } else if is_image(path) {
        "image"
    } else if preview_kind(path).is_some() {
        "document"
    } else {
        "file"
    };

    json!({
        "name": name,
        "path": normalize_path(path),
        "is_dir": is_dir,
        "is_symlink": is_symlink,
        "size": size,
        "modified": modified,
        "extension": extension(path).unwrap_or_default(),
        "kind": kind,
        "is_hidden": is_hidden(path, &name),
    })
}

/// Hidden if a dotfile or (on Windows) marked with the hidden attribute.
fn is_hidden(path: &Path, name: &str) -> bool {
    if name.starts_with('.') {
        return true;
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
        if let Ok(meta) = fs::metadata(path) {
            return meta.file_attributes() & FILE_ATTRIBUTE_HIDDEN != 0;
        }
    }
    let _ = path;
    false
}

/// Directories first, then case-insensitive by name.
fn sort_entries(entries: &mut [Value]) {
    entries.sort_by(|a, b| {
        let a_dir = a.get("is_dir").and_then(Value::as_bool).unwrap_or(false);
        let b_dir = b.get("is_dir").and_then(Value::as_bool).unwrap_or(false);
        b_dir.cmp(&a_dir).then_with(|| {
            let a_name = a.get("name").and_then(Value::as_str).unwrap_or("");
            let b_name = b.get("name").and_then(Value::as_str).unwrap_or("");
            a_name.to_lowercase().cmp(&b_name.to_lowercase())
        })
    });
}

/// Recursively copies a file or directory.
fn copy_recursive(source: &Path, target: &Path) -> Result<()> {
    if source.is_dir() {
        fs::create_dir_all(target)?;
        for item in fs::read_dir(source)? {
            let item = item?;
            copy_recursive(&item.path(), &target.join(item.file_name()))?;
        }
    } else {
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::copy(source, target)?;
    }
    Ok(())
}

/// Prevents renaming onto an existing sibling (besides the source itself).
fn ensure_unique_name(source: &Path, new_name: &str) -> Result<()> {
    if let Some(parent) = source.parent() {
        let candidate = parent.join(new_name);
        if candidate != source && candidate.exists() {
            bail!("Already exists: {}", normalize_path(&candidate));
        }
    }
    Ok(())
}

/// Prevents recursive copy/move of a directory into itself or one of its children.
fn reject_copy_into_self(source: &Path, destination: &Path) -> Result<()> {
    if source.is_dir() {
        let source = fs::canonicalize(source)?;
        let destination = fs::canonicalize(destination)?;
        if destination.starts_with(&source) {
            bail!("Cannot copy or move a folder into itself");
        }
    }
    Ok(())
}

fn file_name(path: &Path) -> Result<String> {
    path.file_name()
        .map(|n| n.to_string_lossy().to_string())
        .with_context(|| format!("Invalid name: {}", normalize_path(path)))
}

fn extension(path: &Path) -> Option<String> {
    path.extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .filter(|e| !e.is_empty())
}

/// Normalizes a path for display: native separators, no `\\?\` verbatim prefix.
fn normalize_path(path: &Path) -> String {
    let text = path.to_string_lossy().to_string();
    #[cfg(target_os = "windows")]
    {
        return text.trim_start_matches(r"\\?\").to_string();
    }
    #[cfg(not(target_os = "windows"))]
    {
        text
    }
}

fn str_param(params: &Value, key: &str) -> Result<String> {
    params
        .get(key)
        .and_then(Value::as_str)
        .map(str::to_owned)
        .filter(|s| !s.is_empty())
        .with_context(|| format!("Missing parameter '{key}'"))
}

fn str_list_param(params: &Value, key: &str) -> Result<Vec<String>> {
    let list = params
        .get(key)
        .and_then(Value::as_array)
        .with_context(|| format!("Missing parameter '{key}'"))?;
    let items: Vec<String> = list
        .iter()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect();
    if items.is_empty() {
        bail!("Parameter '{key}' is empty");
    }
    Ok(items)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn lists_directory_with_parent_and_entries() {
        let dir = std::env::temp_dir().join(format!("lp_fs_test_{}", std::process::id()));
        fs::create_dir_all(dir.join("sub")).unwrap();
        let mut file = fs::File::create(dir.join("note.txt")).unwrap();
        file.write_all(b"hello").unwrap();

        let result = list_dir(dir.to_str().unwrap()).unwrap();
        assert!(result["parent"].is_string() || result["parent"].is_null());
        let entries = result["entries"].as_array().unwrap();
        assert!(entries.iter().any(|e| e["name"] == "sub" && e["is_dir"] == true));
        assert!(entries.iter().any(|e| e["name"] == "note.txt" && e["size"] == 5));

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn image_and_preview_kinds_are_detected() {
        assert!(is_image(Path::new("photo.JPG")));
        assert!(is_image(Path::new("logo.png")));
        assert!(!is_image(Path::new("doc.txt")));
        assert_eq!(preview_kind(Path::new("drawing.dxf")).as_deref(), Some("dxf"));
        assert_eq!(preview_kind(Path::new("scan.PDF")).as_deref(), Some("pdf"));
        assert!(preview_kind(Path::new("note.txt")).is_none());
    }

    #[test]
    fn rename_rejects_separators_and_existing_target() {
        let dir = std::env::temp_dir().join(format!("lp_fs_rename_{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let src = dir.join("a.txt");
        fs::write(&src, b"x").unwrap();
        let existing = dir.join("b.txt");
        fs::write(&existing, b"y").unwrap();

        assert!(rename_item(src.to_str().unwrap(), "sub/c.txt").is_err());
        assert!(rename_item(src.to_str().unwrap(), "b.txt").is_err());

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn copy_and_move_reject_destination_inside_source() {
        let dir = std::env::temp_dir().join(format!("lp_fs_nested_{}", std::process::id()));
        let source = dir.join("source");
        let destination = source.join("child");
        fs::create_dir_all(&destination).unwrap();

        let source_path = source.to_string_lossy().to_string();
        let destination_path = destination.to_str().unwrap();
        assert!(copy_items(&[source_path.clone()], destination_path).is_err());
        assert!(move_items(&[source_path], destination_path).is_err());

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn missing_parameter_produces_error() {
        assert!(handle("get_directory", &json!({})).is_err());
        assert!(handle("unknown_op", &json!({})).is_err());
    }
}
