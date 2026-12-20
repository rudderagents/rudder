#!/bin/sh
# Builds the `rudder` launcher plus the seed runtime for both Mac and both Linux architectures into rudderd/dist/, signs each Mac one
# with the Developer ID certificate (hardened runtime, packaging/macos/rudder.entitlements), optionally notarizes
# them, and prints the SHA-256s that go into packaging/homebrew/rudder.rb. Linux builds are neither signed nor
# notarized. See the release section of the README and the distribution notes.
#
#   RUDDER_PLATFORMS       platforms to build, default "darwin linux"; either one alone also works.
#   RUDDER_DIST            output directory, default dist (relative to rudderd/); it is emptied first.
#   RUDDER_SIGN_IDENTITY   codesign identity, required when darwin is built: a "Developer ID Application: …"
#                          certificate for a release, or `-` to sign ad hoc for a local test build that is not released.
#   RUDDER_UNIVERSAL=1     also lipo the two builds into dist/rudder-$version-darwin-universal/rudder (the one the
#                          Mac app embeds); it is signed like the others but has no tarball.
#   RUDDER_UNIVERSAL_ONLY=1  produce the universal binary without standalone archives (Darwin-only).
#   RUDDER_NOTARIZE=1      submit each binary to Apple's notary service and wait for the verdict. Accepts
#                          RUDDER_NOTARY_PROFILE or
#   RUDDER_NOTARY_KEY      path to the App Store Connect API key (.p8, never in the repo),
#   RUDDER_NOTARY_KEY_ID   its key id, and
#   RUDDER_NOTARY_ISSUER   its issuer id.
#   RUDDER_INCLUDE_RUST_SIDECAR=1  stage & verify the < 2 MB rudder-daemon-ffi shared library alongside `rudder`.
#   RUDDER_RUST_SIDECAR_DIR        sidecar directory (default: native, relative to rudderd/ or absolute).
#   RUDDER_SKIP_LAUNCHER=1 leave the Rust launcher out (development only, for a host with no cross toolchain for the
#                          target; the archive then has no bin/rudder). CI never sets it.
#
# Each archive holds bin/rudder (the launcher), libexec/rudder-runtime (the Bun-compiled runtime),
# libexec/rudder-runtime.version, an optional native sidecar next to the runtime, and THIRD_PARTY_NOTICES. The universal
# build the Mac app embeds stays one single-file `rudder`.
#
# A bare Mach-O cannot carry a stapled ticket, so Gatekeeper looks the notarization up online on first launch.
set -eu
cd "$(dirname "$0")/.."
. ./scripts/release-jobs.sh
arch_jobs=${RUDDER_CLI_ARCH_JOBS:-2}
validate_arch_jobs "$arch_jobs"

platforms=${RUDDER_PLATFORMS:-darwin linux}
dist=${RUDDER_DIST:-dist}
want_darwin=0
want_linux=0
for platform in $platforms; do
  case "$platform" in
    darwin) want_darwin=1 ;;
    linux) want_linux=1 ;;
    *) echo "unknown platform $platform in RUDDER_PLATFORMS (use darwin and/or linux)" >&2; exit 1 ;;
  esac
done
universal_only=${RUDDER_UNIVERSAL_ONLY:-0}
if [ "$universal_only" = "1" ] && {
  [ "$want_darwin" != "1" ] || [ "$want_linux" != "0" ] ||
    [ "${RUDDER_UNIVERSAL:-0}" != "1" ] || [ "${RUDDER_NOTARIZE:-0}" != "0" ]
}; then
  echo "RUDDER_UNIVERSAL_ONLY=1 requires Darwin-only, RUDDER_UNIVERSAL=1 and RUDDER_NOTARIZE=0" >&2
  exit 1
fi
identity=-
if [ "$want_darwin" = "1" ]; then
  identity=${RUDDER_SIGN_IDENTITY:?set RUDDER_SIGN_IDENTITY to a Developer ID Application identity, or - for a local unsigned build}
fi
entitlements=../packaging/macos/rudder.entitlements
# Kept the same for every release: macOS privacy (TCC) grants follow the designated requirement, which is this
# identifier plus the team, so a signed upgrade keeps the owner's folder-access answers.
bundle_id=com.zysuccess.rudder

version=$(bun run src/main.ts --version | sed 's/^rudder //')
notices=../packaging/notices
# The notices name the Bun release whose license text they carry; a different Bun needs them refreshed first.
if [ "$(bun --version)" != "$(cat "$notices/BUN_VERSION")" ]; then
  echo "bun $(bun --version) differs from $notices/BUN_VERSION; refresh BUN-LICENSE.md from that Bun release" >&2
  exit 1
fi
rm -rf "$dist"
mkdir -p "$dist"

skip_launcher=${RUDDER_SKIP_LAUNCHER:-0}
include_rust_sidecar=${RUDDER_INCLUDE_RUST_SIDECAR:-0}
rust_sidecar_dir=${RUDDER_RUST_SIDECAR_DIR:-native}
max_sidecar_bytes=2097152

sidecar_lib_name() {
  case "$1" in
    darwin) echo "librudder_daemon_ffi.dylib" ;;
    linux) echo "librudder_daemon_ffi.so" ;;
    *) return 1 ;;
  esac
}

host_os_arch() {
  host_os=$(uname -s | tr '[:upper:]' '[:lower:]')
  host_arch=$(uname -m)
  case "$host_arch" in
    x86_64|amd64) host_arch=x64 ;;
    aarch64|arm64) host_arch=arm64 ;;
  esac
  echo "$host_os-$host_arch"
}

stage_rust_sidecar() {
  [ "$include_rust_sidecar" = "1" ] || return 0
  os=$1
  arch=$2
  out_dir=$3
  lib=$(sidecar_lib_name "$os")
  src=""
  if [ -f "$rust_sidecar_dir/$os-$arch/$lib" ]; then
    src="$rust_sidecar_dir/$os-$arch/$lib"
  elif [ "$os-$arch" = "$(host_os_arch)" ] && [ -f "$rust_sidecar_dir/$lib" ]; then
    src="$rust_sidecar_dir/$lib"
  fi
  if [ -z "$src" ]; then
    echo "rust sidecar missing for $os-$arch ($rust_sidecar_dir/$os-$arch/$lib)" >&2
    exit 1
  fi
  size=$(wc -c < "$src" | tr -d ' ')
  if [ "$size" -ge "$max_sidecar_bytes" ]; then
    echo "rust sidecar $src exceeds 2 MB budget ($size >= $max_sidecar_bytes bytes)" >&2
    exit 1
  fi
  cp "$src" "$out_dir/$lib"
  if [ "$os" = "darwin" ]; then
    sign_darwin_dylib "$out_dir/$lib"
  fi
}

launcher_triple() {
  case "$1-$2" in
    darwin-arm64) echo aarch64-apple-darwin ;;
    darwin-x64) echo x86_64-apple-darwin ;;
    linux-arm64) echo aarch64-unknown-linux-gnu ;;
    linux-x64) echo x86_64-unknown-linux-gnu ;;
    *) return 1 ;;
  esac
}

# Writes the layout every archive shares: the runtime's version file, then the launcher unless skipped.
build_launcher() {
  os=$1
  arch=$2
  out_dir=$3
  printf '%s\n' "$version" > "$out_dir/libexec/rudder-runtime.version"
  [ "$skip_launcher" != "1" ] || return 0
  mkdir -p "$out_dir/bin"
  python3 ../tools/build_launcher.py build --target "$(launcher_triple "$os" "$arch")" --out "$out_dir/bin/rudder" --check-size
}

# Archive members, relative to the staging directory (the launcher is absent only under RUDDER_SKIP_LAUNCHER=1).
archive_members() {
  dir=$1
  os=$2
  members=""
  [ "$skip_launcher" = "1" ] || members="bin/rudder"
  members="$members libexec/rudder-runtime libexec/rudder-runtime.version"
  sidecar=$(sidecar_lib_name "$os")
  if [ -f "$dir/libexec/$sidecar" ]; then members="$members libexec/$sidecar"; fi
  echo "$members THIRD_PARTY_NOTICES"
}

sign_darwin() {
  if [ "$identity" = "-" ]; then
    codesign --force --sign - --identifier "$bundle_id" "$1"
  else
    codesign --force --options runtime --timestamp --entitlements "$entitlements" \
      --identifier "$bundle_id" --sign "$identity" "$1"
  fi
  codesign --verify --strict --verbose=2 "$1"
}

sign_darwin_dylib() {
  if [ "$identity" = "-" ]; then
    codesign --force --sign - --identifier "${bundle_id}.native" "$1"
  else
    codesign --force --options runtime --timestamp --identifier "${bundle_id}.native" \
      --sign "$identity" "$1"
  fi
  codesign --verify --strict --verbose=2 "$1"
}

build_darwin() {
  arch=$1
  name="rudder-$version-darwin-$arch"
  mkdir -p "$dist/$name/libexec"
  release_phase compile "$arch"
  bun build src/main.ts --compile --target="bun-darwin-$arch" --outfile "$dist/$name/libexec/rudder-runtime"
  build_launcher darwin "$arch" "$dist/$name"
  release_phase sign "$arch"
  sign_darwin "$dist/$name/libexec/rudder-runtime"
  [ "$skip_launcher" = "1" ] || sign_darwin "$dist/$name/bin/rudder"
  stage_rust_sidecar darwin "$arch" "$dist/$name/libexec"
}

archive_darwin() {
  arch=$1
  name="rudder-$version-darwin-$arch"
  if [ "$universal_only" != "1" ]; then
    release_phase archive "$arch"
    cp -R "$notices" "$dist/$name/THIRD_PARTY_NOTICES"
    # shellcheck disable=SC2046
    tar -czf "$dist/$name.tar.gz" -C "$dist/$name" $(archive_members "$dist/$name" darwin)
  fi
}

build_and_archive_darwin() {
  build_darwin "$1"
  archive_darwin "$1"
}

notarytool() {
  if [ -n "${RUDDER_NOTARY_PROFILE:-}" ]; then
    xcrun notarytool "$@" --keychain-profile "$RUDDER_NOTARY_PROFILE"
  else
    xcrun notarytool "$@" --key "$RUDDER_NOTARY_KEY" --key-id "$RUDDER_NOTARY_KEY_ID" --issuer "$RUDDER_NOTARY_ISSUER"
  fi
}

submission_id() {
  id=$(plutil -extract id raw "$1") || return 1
  printf '%s\n' "$id" | grep -Ei '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
}

submit_darwin() {
  arch=$1
  name="rudder-$version-darwin-$arch"
  release_phase notarize "$arch"
  # Every signed Mach-O goes into the one submission: the launcher, the runtime and the sidecar when present.
  rm -rf "$dist/$name-notarize"
  mkdir -p "$dist/$name-notarize"
  cp -R "$dist/$name/libexec" "$dist/$name-notarize/libexec"
  rm -f "$dist/$name-notarize/libexec/rudder-runtime.version"
  [ "$skip_launcher" = "1" ] || { mkdir -p "$dist/$name-notarize/bin"; cp "$dist/$name/bin/rudder" "$dist/$name-notarize/bin/rudder"; }
  ditto -c -k "$dist/$name-notarize" "$dist/$name-notarize.zip"
  rm -rf "$dist/$name-notarize"
  if ! notarytool submit "$dist/$name-notarize.zip" --no-wait --output-format json > "$dist/$name-notary-submit.json"; then
    echo "notary: $name submission failed" >&2
    return 1
  fi
  if ! id=$(submission_id "$dist/$name-notary-submit.json"); then
    echo "notary: $name response has no valid submission ID" >&2
    return 1
  fi
  echo "notary: $name submitted ($id)"
}

wait_darwin() {
  arch=$1
  name="rudder-$version-darwin-$arch"
  id=$(submission_id "$dist/$name-notary-submit.json")
  release_phase notarize "$arch"
  if ! notarytool wait "$id" --timeout 20m --output-format json > "$dist/$name-notary.json"; then
    echo "notary: $name wait failed ($id); inspect with notarytool info or wait using the same ID" >&2
    return 1
  fi
  if ! status=$(plutil -extract status raw "$dist/$name-notary.json") ||
    ! receipt_id=$(submission_id "$dist/$name-notary.json"); then
    echo "notary: $name invalid receipt ($id)" >&2
    return 1
  fi
  echo "notary: $name $status ($id)"
  if [ "$status" != "Accepted" ] || [ "$receipt_id" != "$id" ]; then
    echo "notary: $name was not accepted for submission $id" >&2
    return 1
  fi
  rm "$dist/$name-notarize.zip"
}

if [ "$want_darwin" = "1" ]; then
  if [ "${RUDDER_NOTARIZE:-0}" = "1" ]; then
    run_arch_jobs "$arch_jobs" build_darwin arm64 x64
    submit_darwin arm64
    submit_darwin x64
    run_arch_jobs 2 wait_darwin arm64 x64
    run_arch_jobs "$arch_jobs" archive_darwin arm64 x64
  else
    run_arch_jobs "$arch_jobs" build_and_archive_darwin arm64 x64
  fi

  if [ "${RUDDER_UNIVERSAL:-0}" = "1" ]; then
    name="rudder-$version-darwin-universal"
    mkdir -p "$dist/$name"
    lipo -create "$dist/rudder-$version-darwin-arm64/libexec/rudder-runtime" "$dist/rudder-$version-darwin-x64/libexec/rudder-runtime" -output "$dist/$name/rudder"
    binary="$dist/$name/rudder"
    sign_darwin "$binary"
    sidecar=$(sidecar_lib_name darwin)
    if [ "$include_rust_sidecar" = "1" ]; then
      lipo -create "$dist/rudder-$version-darwin-arm64/libexec/$sidecar" "$dist/rudder-$version-darwin-x64/libexec/$sidecar" -output "$dist/$name/$sidecar"
      universal_size=$(wc -c < "$dist/$name/$sidecar" | tr -d ' ')
      if [ "$universal_size" -ge "$max_sidecar_bytes" ]; then
        echo "universal rust sidecar $dist/$name/$sidecar exceeds 2 MB budget ($universal_size >= $max_sidecar_bytes bytes)" >&2
        exit 1
      fi
      sign_darwin_dylib "$dist/$name/$sidecar"
    fi
  fi
fi

# Not signed or notarized: ELF has no equivalent.
build_linux() {
  arch=$1
  name="rudder-$version-linux-$arch"
  mkdir -p "$dist/$name/libexec"
  release_phase compile "$arch"
  bun build src/main.ts --compile --target="bun-linux-$arch" --outfile "$dist/$name/libexec/rudder-runtime"
  build_launcher linux "$arch" "$dist/$name"
  stage_rust_sidecar linux "$arch" "$dist/$name/libexec"
  release_phase archive "$arch"
  cp -R "$notices" "$dist/$name/THIRD_PARTY_NOTICES"
  # shellcheck disable=SC2046
  tar -czf "$dist/$name.tar.gz" -C "$dist/$name" $(archive_members "$dist/$name" linux)
}

if [ "$want_linux" = "1" ]; then
  run_arch_jobs "$arch_jobs" build_linux x64 arm64
fi

if [ "$want_darwin" = "1" ]; then
  # The native one must still start under the hardened runtime.
  release_phase smoke
  native_darwin=$(uname -m | sed 's/x86_64/x64/')
  smoke_dir="$dist/rudder-$version-darwin-$native_darwin"
  [ "$skip_launcher" = "1" ] || "$smoke_dir/bin/rudder" --launcher-version
  "$smoke_dir/libexec/rudder-runtime" --version
fi
if [ "$want_linux" = "1" ]; then
  if [ "$(uname -s)" = "Linux" ]; then
    native_linux=$(uname -m | sed 's/x86_64/x64/;s/aarch64/arm64/')
    smoke_dir="$dist/rudder-$version-linux-$native_linux"
    [ "$skip_launcher" = "1" ] || "$smoke_dir/bin/rudder" --launcher-version
    "$smoke_dir/libexec/rudder-runtime" --version
  else
    # A Linux binary cannot run here: check the ELF magic and e_machine (offset 18, little endian) instead.
    for arch in x64 arm64; do
      case "$arch" in x64) want="3e 00" ;; arm64) want="b7 00" ;; esac
      elfs="$dist/rudder-$version-linux-$arch/libexec/rudder-runtime"
      [ "$skip_launcher" = "1" ] || elfs="$elfs $dist/rudder-$version-linux-$arch/bin/rudder"
      for binary in $elfs; do
        magic=$(od -An -tx1 -N4 "$binary" | tr -s ' ' | sed 's/^ //;s/ $//')
        machine=$(od -An -tx1 -j18 -N2 "$binary" | tr -s ' ' | sed 's/^ //;s/ $//')
        if [ "$magic" != "7f 45 4c 46" ] || [ "$machine" != "$want" ]; then
          echo "$binary is not an ELF for linux-$arch (magic '$magic', e_machine '$machine')" >&2
          exit 1
        fi
      done
    done
    echo "linux builds are ELF for x64 and arm64 (not run on $(uname -s))"
  fi
fi

echo
echo "rudder $version"
if [ "$universal_only" = "1" ]; then
  set -- "$dist/rudder-$version-darwin-universal/rudder"
else
  set -- "$dist"/*.tar.gz "$dist"/*/libexec/rudder-runtime
  if [ "$skip_launcher" != "1" ]; then set -- "$@" "$dist"/*/bin/rudder; fi
  if [ -f "$dist/rudder-$version-darwin-universal/rudder" ]; then set -- "$@" "$dist/rudder-$version-darwin-universal/rudder"; fi
fi
ls -l "$@"
if [ "$want_darwin" = "1" ]; then
  echo
  codesign -dv "$dist/rudder-$version-darwin-$native_darwin/libexec/rudder-runtime" 2>&1 | grep -E '^(Identifier|Authority|TeamIdentifier|Runtime Version|Timestamp)='
fi
echo
release_phase checksum
shasum -a 256 "$@"
