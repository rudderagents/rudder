#!/bin/sh
# Builds the Windows launcher (`rudder.exe`) and the seed runtime (`runtime/rudder.exe`, with `runtime/version`)
# for x64 and arm64 into rudderd/dist/, zips each, and prints the SHA-256s that go into packaging/windows/ (Scoop `hash`, winget `InstallerSha256`).
#
# Runs both on native Windows (Git Bash, setting PE metadata on runtime/rudder.exe and building the launcher with MSVC)
# and on macOS/Linux cross-build hosts (via `cargo xwin`; Bun only writes --windows-title/--windows-version metadata on
# Windows). The binaries produced here are NOT code-signed; release signing happens separately after build.
# RUDDER_WINDOWS_ARCHS selects which architectures to build (default "x64 arm64"). RUDDER_SKIP_LAUNCHER=1 leaves out
# the launcher for a development host that cannot build it; CI never sets it.
set -eu
cd "$(dirname "$0")/.."
. ./scripts/release-jobs.sh
arch_jobs=${RUDDER_CLI_ARCH_JOBS:-2}
validate_arch_jobs "$arch_jobs"

archs=${RUDDER_WINDOWS_ARCHS:-"x64 arm64"}
for arch in $archs; do
  case "$arch" in
    x64|arm64) ;;
    *) echo "unknown arch $arch in RUDDER_WINDOWS_ARCHS (use x64 and/or arm64)" >&2; exit 1 ;;
  esac
done

case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*|Windows_NT) is_windows_host=1 ;;
  *) is_windows_host=0 ;;
esac

resolve_python() {
  if [ -n "${PYTHON:-}" ]; then
    printf '%s\n' "$PYTHON"
    return 0
  fi
  for candidate in python3 python; do
    if command -v "$candidate" >/dev/null 2>&1 && "$candidate" -c "import sys" >/dev/null 2>&1; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  echo "python3 or python is required to build the Windows package" >&2
  return 1
}

py=$(resolve_python)

zip_archive() {
  archive_path=$1
  shift
  if command -v zip >/dev/null 2>&1; then
    zip -q -X -r "$archive_path" "$@"
    return 0
  fi
  "$py" - "$archive_path" "$@" <<'PY'
import pathlib, sys, zipfile

archive = pathlib.Path(sys.argv[1])
members = sys.argv[2:]
with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED) as zf:
    for raw in members:
        path = pathlib.Path(raw)
        if path.is_dir():
            for item in sorted(p for p in path.rglob("*") if p.is_file()):
                zf.write(item, item.as_posix())
        else:
            zf.write(path, path.as_posix())
PY
}

print_sha256() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$@"
  else
    sha256sum "$@"
  fi
}

version=$(bun run src/main.ts --version | sed 's/^rudder //')
win_version="${version%%-*}.0"
notices=../packaging/notices
# The notices name the Bun release whose license text they carry; a different Bun needs them refreshed first.
if [ "$(bun --version)" != "$(tr -d '[:space:]' < "$notices/BUN_VERSION")" ]; then
  echo "bun $(bun --version) differs from $notices/BUN_VERSION; refresh BUN-LICENSE.md from that Bun release" >&2
  exit 1
fi
dist=${RUDDER_DIST:-dist}
mkdir -p "$dist"
skip_launcher=${RUDDER_SKIP_LAUNCHER:-0}

build_windows() {
  arch=$1
  name="rudder-$version-windows-$arch"
  rm -rf "$dist/$name" "$dist/$name.zip"
  mkdir -p "$dist/$name/runtime"
  release_phase compile "$arch"
  if [ "$is_windows_host" = "1" ]; then
    bun build src/main.ts --compile --target="bun-windows-$arch" \
      --windows-title "Rudder" \
      --windows-publisher "Rudder" \
      --windows-version "$win_version" \
      --windows-description "Rudder daemon runtime" \
      --windows-copyright "Copyright 2026 Yu Zhu" \
      --outfile "$dist/$name/runtime/rudder.exe"
  else
    bun build src/main.ts --compile --target="bun-windows-$arch" --outfile "$dist/$name/runtime/rudder.exe"
  fi
  printf '%s\n' "$version" > "$dist/$name/runtime/version"
  members="runtime/rudder.exe runtime/version"
  if [ "$skip_launcher" != "1" ]; then
    case "$arch" in
      x64) triple=x86_64-pc-windows-msvc ;;
      arm64) triple=aarch64-pc-windows-msvc ;;
    esac
    if [ "$is_windows_host" = "1" ]; then
      "$py" ../tools/build_launcher.py build --target "$triple" --out "$dist/$name/rudder.exe" --check-size
    else
      "$py" ../tools/build_launcher.py build --xwin --target "$triple" --out "$dist/$name/rudder.exe" --check-size
    fi
    members="rudder.exe $members"
  fi
  release_phase archive "$arch"
  cp -R ../packaging/notices "$dist/$name/THIRD_PARTY_NOTICES"
  # shellcheck disable=SC2086
  (cd "$dist/$name" && zip_archive "../$name.zip" $members THIRD_PARTY_NOTICES)
}

# shellcheck disable=SC2086
run_arch_jobs "$arch_jobs" build_windows $archs

echo
echo "rudder $version (unsigned)"
ls -l "$dist"/rudder-"$version"-windows-*/runtime/rudder.exe "$dist"/rudder-"$version"-windows-*.zip
echo
release_phase checksum
if [ "$skip_launcher" != "1" ]; then
  print_sha256 "$dist"/rudder-"$version"-windows-*.zip "$dist"/rudder-"$version"-windows-*/runtime/rudder.exe "$dist"/rudder-"$version"-windows-*/rudder.exe
else
  print_sha256 "$dist"/rudder-"$version"-windows-*.zip "$dist"/rudder-"$version"-windows-*/runtime/rudder.exe
fi
