# -*- mode: python ; coding: utf-8 -*-
"""PyInstaller spec for LivePages preview_worker.

Build:  pyinstaller build.spec --clean
Output: dist/preview_worker.exe (Windows) / dist/preview_worker (Linux/macOS)

The worker is a console subprocess that talks to the Rust agent over stdin/stdout
JSON-lines, so the build must keep the console subsystem (console=True). The
parent agent launches it with CREATE_NO_WINDOW — the console window stays hidden
anyway. In windowed mode (console=False) stdio is unavailable on Windows and the
protocol would not work.
"""

from PyInstaller.utils.hooks import collect_data_files

# ezdxf ships font data (SHX/TTF) used by the SVG backend; bundle it.
datas = collect_data_files("ezdxf")

a = Analysis(
    ["preview_worker.py"],
    pathex=[],
    binaries=[],
    datas=datas,
    # Sibling modules are imported lazily by preview_worker; list them explicitly
    # to guarantee they are bundled.
    hiddenimports=["pdf_preview", "dxf_preview", "psd_preview"],
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    # Only the SVG drawing backend is used, so optional GUI/plotting backends are
    # excluded to avoid bloating the binary.
    excludes=[
        "tkinter",
        "unittest",
        "pydoc",
        "test",
        "matplotlib",
        "PyQt5",
        "PyQt6",
        "PySide2",
        "PySide6",
    ],
    noarchive=False,
)

pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.datas,
    [],
    name="preview_worker",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=True,
    upx_exclude=[],
    runtime_tmpdir=None,
    console=True,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)
