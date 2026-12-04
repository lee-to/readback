#!/bin/sh
set -eu

project=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
engines=$(CDPATH= cd -- "${1:?Pass the directory of built engines}" && pwd)
destination=${2:?Pass the archive output directory}
mkdir -p "$destination"
version=$(node -p 'require(process.argv[1]).version' "$project/bb-plugin-readback/package.json")
archive="Readback-bb-$version.zip"
stage=$(mktemp -d "${TMPDIR:-/tmp}/readback-bb.XXXXXX")
trap 'rm -rf "$stage"' EXIT
root="$stage/readback"

node "$project/scripts/bundle-bb.mjs" "$root"
cmp "$root/engine-source/Cargo.toml" "$project/app/src-tauri/Cargo.toml"
cmp "$root/engine-source/Cargo.lock" "$project/app/src-tauri/Cargo.lock"
diff -qr "$root/engine-source/src" "$project/app/src-tauri/src"
test -f "$root/bb-plugin-readback/skills/readback-review/SKILL.md"

add_engine() {
  source_engine="$engines/$1/$2"
  file -b "$source_engine" | grep -Eq "$3"
  if LC_ALL=C grep -aFq -e '/Users/' -e '/home/runner/' -e '/private/tmp/' -e '/private/var/folders/' -e 'D:\a\' -e 'C:\Users\' "$source_engine"; then
    printf 'Local build path in %s\n' "$source_engine" >&2
    exit 1
  fi
  mkdir -p "$root/bb-plugin-readback/engine/$1"
  install -m 755 "$source_engine" "$root/bb-plugin-readback/engine/$1/$2"
}

add_engine darwin-x64 readback 'Mach-O.*x86_64'
add_engine darwin-arm64 readback 'Mach-O.*arm64'
add_engine linux-x64 readback 'ELF.*x86-64'
add_engine linux-arm64 readback 'ELF.*aarch64|ELF.*ARM aarch64'
add_engine win32-x64 readback.exe 'PE32\+.*(x86-64|x86_64)'

(cd "$stage" && zip -qr "$archive" readback)
unzip -tq "$stage/$archive"
mv "$stage/$archive" "$destination/$archive"
printf '%s\n' "$destination/$archive"
