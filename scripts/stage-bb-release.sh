#!/bin/sh
set -eu

archive=${1:?Pass the Readback-bb-VERSION.zip from GitHub Actions}
checkout=${2:?Pass a detached Git worktree of the release source commit}
if git -C "$checkout" symbolic-ref -q HEAD >/dev/null ||
   [ -n "$(git -C "$checkout" status --porcelain)" ]; then
  printf '%s\n' 'Use a clean, detached Git worktree.' >&2
  exit 1
fi

stage=$(mktemp -d "${TMPDIR:-/tmp}/readback-bb-tag.XXXXXX")
trap 'rm -rf "$stage"' EXIT
unzip -q "$archive" 'readback/bb-plugin-readback/*' -d "$stage"
source="$stage/readback/bb-plugin-readback"
target="$checkout/bb-plugin-readback"
node - "$source" "$target" <<'JS'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const [source, target] = process.argv.slice(2);
const manifest = (folder) => JSON.parse(fs.readFileSync(path.join(folder, 'package.json'), 'utf8'));
const built = manifest(source);
const original = manifest(target);
assert.equal(built.name, original.name);
assert.equal(built.version, original.version);
assert.equal(built.bb.app, './app.js');
assert.equal(built.bb.server, './server.js');
assert.ok(!built.dependencies && !built.devDependencies && !built.optionalDependencies && !built.peerDependencies);
for (const file of [
  'app.js', 'ui.js', 'ui.css', 'server.js', 'engine/darwin-arm64/readback',
  'engine/darwin-x64/readback', 'engine/linux-arm64/readback', 'engine/linux-x64/readback',
  'engine/win32-x64/readback.exe', 'skills/readback-review/SKILL.md',
  ...(built.bbMarketplace?.screenshots ?? []),
]) {
  assert.ok(fs.statSync(path.join(source, file)).size > 0, file);
}
JS

cp -pR "$source"/. "$target"/
git -C "$checkout" rm -- bb-plugin-readback/package-lock.json
git -C "$checkout" add -f -- bb-plugin-readback/package.json bb-plugin-readback/app.js \
  bb-plugin-readback/server.js bb-plugin-readback/ui.js bb-plugin-readback/ui.css \
  bb-plugin-readback/assets bb-plugin-readback/skills bb-plugin-readback/screenshots bb-plugin-readback/engine
git -C "$checkout" diff --cached --stat
