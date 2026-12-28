use std::{
    env,
    fs,
    path::{Path, PathBuf},
};

fn collect_assets(root: &Path, dir: &Path, out: &mut Vec<(String, PathBuf)>) {
    println!("cargo:rerun-if-changed={}", dir.display());
    let entries = fs::read_dir(dir)
        .unwrap_or_else(|error| panic!("cannot read VideoFlow frontend directory {}: {error}", dir.display()));
    for entry in entries {
        let entry = entry.expect("cannot read VideoFlow frontend directory entry");
        let path = entry.path();
        if path.is_dir() {
            collect_assets(root, &path, out);
        } else if path.is_file() {
            println!("cargo:rerun-if-changed={}", path.display());
            let relative = path
                .strip_prefix(root)
                .expect("frontend asset must be inside the repository root")
                .to_string_lossy()
                .replace('\\', "/");
            out.push((relative, path));
        }
    }
}

fn rust_string(value: &str) -> String {
    format!("{value:?}")
}

fn main() {
    let manifest_dir = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR is set"));
    println!("cargo:rerun-if-env-changed=VIDEOFLOW_FRONTEND_DIR");
    let frontend_root = env::var_os("VIDEOFLOW_FRONTEND_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| manifest_dir.join("../videoflow"));
    let repo_root = frontend_root.canonicalize().unwrap_or_else(|error| {
        panic!("VideoFlow frontend directory is unavailable; set VIDEOFLOW_FRONTEND_DIR: {error}")
    });
    let index = repo_root.join("index.html");
    if !index.is_file() {
        panic!("VideoFlow stage-07 index.html not found at {} (set VIDEOFLOW_FRONTEND_DIR to its distribution root)", index.display());
    }
    println!("cargo:rerun-if-changed={}", index.display());

    // Embed the existing stage-07 frontend directly from the repository. This
    // creates no second source tree and the installed agent remains self-contained.
    let mut assets = Vec::new();
    for dir in [repo_root.join("js"), repo_root.join("styles")] {
        if !dir.is_dir() {
            panic!("required VideoFlow frontend directory not found: {}", dir.display());
        }
        collect_assets(&repo_root, &dir, &mut assets);
    }
    assets.sort_by(|a, b| a.0.cmp(&b.0));

    let mut generated = format!(
        "pub static VIDEOFLOW_INDEX_HTML: &[u8] = include_bytes!({});\n",
        rust_string(&index.to_string_lossy())
    );
    generated.push_str("pub static VIDEOFLOW_ASSETS: &[(&str, &[u8])] = &[\n");
    for (relative, path) in assets {
        generated.push_str(&format!(
            "    ({}, include_bytes!({})),\n",
            rust_string(&relative),
            rust_string(&path.to_string_lossy())
        ));
    }
    generated.push_str("];\n");

    let out_dir = PathBuf::from(env::var_os("OUT_DIR").expect("OUT_DIR is set"));
    fs::write(out_dir.join("videoflow_frontend.rs"), generated)
        .expect("cannot write embedded VideoFlow frontend manifest");

    // `bundle.resources` (`resources/*`) must match at least one file, otherwise
    // `tauri_build` aborts with "glob pattern resources/* path not found". The
    // folder normally holds locally built worker binaries (untracked build
    // artifacts); a clean checkout has none, so development builds create the
    // folder with a placeholder. A non-empty folder (release bundling) is left
    // untouched.
    let resources_dir = manifest_dir.join("resources");
    if !resources_dir.is_dir() {
        fs::create_dir(&resources_dir).unwrap_or_else(|error| {
            panic!("cannot create resources directory {}: {error}", resources_dir.display())
        });
    }
    println!("cargo:rerun-if-changed={}", resources_dir.display());
    let has_entries = fs::read_dir(&resources_dir)
        .map(|mut entries| entries.next().is_some())
        .unwrap_or_else(|error| panic!("cannot read resources directory {}: {error}", resources_dir.display()));
    if !has_entries {
        fs::write(
            resources_dir.join("PLACEHOLDER.txt"),
            "Placeholder for development builds; release bundling puts locally built worker binaries here.\n",
        )
        .unwrap_or_else(|error| {
            panic!("cannot write resources placeholder in {}: {error}", resources_dir.display())
        });
    }

    tauri_build::build()
}
