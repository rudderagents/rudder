#!/usr/bin/env python3
"""Build the tiny `rudder-launcher` binary for one release target and copy it to --out.

The launcher ships as `bin/rudder` (Unix) or `rudder.exe` (Windows) next to the Bun-compiled seed runtime, so it must
stay small: --check-size fails above MAX_BYTES.
"""

from __future__ import annotations

import argparse
import os
from pathlib import Path
import shutil
import subprocess
import sys

MAX_BYTES = 2_097_152
REPO_ROOT = Path(__file__).resolve().parents[1]
CRATES = REPO_ROOT / "crates"

RUST_TRIPLES = {
    "darwin-arm64": "aarch64-apple-darwin",
    "darwin-x64": "x86_64-apple-darwin",
    "linux-arm64": "aarch64-unknown-linux-gnu",
    "linux-x64": "x86_64-unknown-linux-gnu",
    "windows-arm64": "aarch64-pc-windows-msvc",
    "windows-x64": "x86_64-pc-windows-msvc",
}


def built_path(target: str, env: dict[str, str]) -> Path:
    target_dir = Path(env["CARGO_TARGET_DIR"]) if env.get("CARGO_TARGET_DIR") else CRATES / "target"
    name = "rudder-launcher.exe" if "windows" in target else "rudder-launcher"
    return target_dir / target / "release" / name


def build(target: str, out: Path, *, xwin: bool = False, check_size: bool = False,
          runner=subprocess.run, env: dict[str, str] | None = None) -> int:
    """Returns the process exit code; prints the size when it is over budget."""
    if target not in RUST_TRIPLES.values():
        print(f"unknown rust target {target}; expected one of {sorted(RUST_TRIPLES.values())}", file=sys.stderr)
        return 2
    env = dict(os.environ if env is None else env)
    cargo_bin = Path.home() / ".cargo" / "bin"
    path_parts = [part for part in env.get("PATH", "").split(os.pathsep) if part]
    if cargo_bin.is_dir() and str(cargo_bin) not in path_parts:
        path_parts = [str(cargo_bin), *path_parts]
    if xwin and sys.platform == "darwin":
        for candidate in (
            Path("/opt/homebrew/opt/llvm/bin"),
            Path("/opt/homebrew/opt/lld/bin"),
            Path("/usr/local/opt/llvm/bin"),
            Path("/usr/local/opt/lld/bin"),
        ):
            if candidate.is_dir() and str(candidate) not in path_parts:
                path_parts.append(str(candidate))
    env["PATH"] = os.pathsep.join(path_parts)
    if target in ("aarch64-unknown-linux-gnu", "x86_64-unknown-linux-gnu") and hasattr(os, "uname"):
        uname = os.uname()
        host_sys = getattr(uname, "sysname", "").lower()
        host_arch = uname.machine.lower()
        if target == "aarch64-unknown-linux-gnu" and (host_sys != "linux" or host_arch not in ("aarch64", "arm64")):
            env.setdefault("CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER", "aarch64-linux-gnu-gcc")
        elif target == "x86_64-unknown-linux-gnu" and (host_sys != "linux" or host_arch not in ("x86_64", "amd64")):
            env.setdefault("CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER", "x86_64-linux-gnu-gcc")
    env["CARGO_PROFILE_RELEASE_STRIP"] = "symbols"
    argv = ["cargo", "xwin", "build"] if xwin else ["cargo", "build"]
    argv += ["--release", "-p", "rudder-launcher", "--target", target]
    # Run inside crates/ so crates/rust-toolchain.toml selects the pinned toolchain.
    result = runner(argv, cwd=CRATES, env=env)
    if result.returncode != 0:
        print(f"launcher build failed for {target} (exit {result.returncode})", file=sys.stderr)
        return result.returncode or 1
    built = built_path(target, env)
    out.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(built, out)
    out.chmod(0o755)
    size = out.stat().st_size
    if check_size and size > MAX_BYTES:
        print(f"launcher {out} is {size} bytes, over the {MAX_BYTES} byte budget", file=sys.stderr)
        return 1
    print(f"launcher {target}: {size} bytes -> {out}")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    build_cmd = sub.add_parser("build")
    build_cmd.add_argument("--target", required=True, help="rust triple")
    build_cmd.add_argument("--out", required=True, type=Path)
    build_cmd.add_argument("--xwin", action="store_true", help="use cargo xwin (Windows MSVC targets from Linux)")
    build_cmd.add_argument("--check-size", action="store_true")
    args = parser.parse_args(argv)
    return build(args.target, args.out, xwin=args.xwin, check_size=args.check_size)


if __name__ == "__main__":
    sys.exit(main())
