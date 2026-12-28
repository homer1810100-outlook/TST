# -*- mode: python ; coding: utf-8 -*-
"""PyInstaller spec for LivePages email_worker.

Build:  pyinstaller build.spec --clean
Output: dist/email_worker.exe (Windows) / dist/email_worker (Linux/macOS)

The worker is a console subprocess that talks to the Rust agent over stdin/stdout
JSON-lines, so the build must keep the console subsystem
(console=True). The parent agent launches it with CREATE_NO_WINDOW — the console
window stays hidden anyway. In windowed mode (console=False) stdio is unavailable
on Windows and the protocol would not work.
"""

a = Analysis(
    ["email_worker.py"],
    pathex=[],
    binaries=[],
    datas=[],
    # smtp_client.py sits alongside and is imported at the top level; we list it
    # explicitly to guarantee it is included in the build.
    hiddenimports=["smtp_client"],
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    # The worker uses only the standard library — heavy third-party
    # packages are excluded to avoid bloating the binary.
    excludes=["tkinter", "unittest", "pydoc", "test"],
    noarchive=False,
)

pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.datas,
    [],
    name="email_worker",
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
