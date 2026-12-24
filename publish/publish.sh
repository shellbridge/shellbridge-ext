#!/usr/bin/env bash
# Builds store-ready extension packages for Chrome and Firefox.
#
#   bash publish/publish.sh                 # both stores, version from manifest.json
#   bash publish/publish.sh --chrome        # Chrome package only
#   bash publish/publish.sh --firefox       # Firefox package only
#   bash publish/publish.sh --version 0.3.0 # override the manifest version
#   bash publish/publish.sh --keep          # keep the unpacked staging directories
#   bash publish/publish.sh --bump patch    # raise manifest.json 0.2.1 -> 0.2.2, then build
#                                           # (patch | minor | major)
#
# Versions are X.Y.Z with every part a single digit (0-9). A part never reaches 10: after 0.2.9
# comes 0.3.0, and after 0.9.9 comes 1.0.0. 0.2.10 is refused, and --bump carries overflow.
#
# Output (publish/dist/, gitignored):
#   shellbridge-chrome-<version>.zip   upload to the Chrome Web Store
#   shellbridge-firefox-<version>.zip  upload to addons.mozilla.org
#   shellbridge-chrome-0.2.5/          fixed load-unpacked copy of the latest Chrome build
#   With --keep, the unpacked staging directories stay for load-unpacked/about:debugging checks.
#
# The source tree is never modified: each build is assembled in a staging directory from the
# files that actually ship, so tests and the publish script itself never end up in a package.
#
# Firefox notes:
# - Firefox has no background service workers; the package replaces service_worker with
#   background.scripts (an event page) and drops "type".
# - The add-on ID is mandatory for MV3 signing and permanent once AMO signs it. Set it here or
#   pass --firefox-id / SHELLBRIDGE_FIREFOX_ID. Format: name@domain.
# - data_collection_permissions is mandatory for new AMO submissions since 2025-11-03. It needs
#   strict_min_version 142.0 or later, which Firefox for Android requires.
#
# Requires: zip and node (WSL: bash publish/publish.sh). Nothing else.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
out="$root/publish/dist"

firefox_id="${SHELLBRIDGE_FIREFOX_ID:-shellbridge-firefox@dpax.fr}"
version=""
bump=""
build_chrome=0
build_firefox=0
keep=0

die() { echo "publish: $*" >&2; exit 1; }
usage() {
  sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//' >&2
  exit 2
}

while [ $# -gt 0 ]; do
  case "$1" in
    --chrome) build_chrome=1 ;;
    --firefox) build_firefox=1 ;;
    --version) shift; [ $# -ge 1 ] || usage; version="$1" ;;
    --firefox-id) shift; [ $# -ge 1 ] || usage; firefox_id="$1" ;;
    --bump) shift; [ $# -ge 1 ] || usage; bump="$1" ;;
    --keep) keep=1 ;;
    -h|--help) usage ;;
    *) die "unknown option: $1 (try --help)" ;;
  esac
  shift
done
[ "$build_chrome" -eq 1 ] || [ "$build_firefox" -eq 1 ] || { build_chrome=1; build_firefox=1; }

command -v zip >/dev/null 2>&1 || die "zip not found"
command -v node >/dev/null 2>&1 || die "node not found"

cd "$root"
[ -f manifest.json ] || die "run from the extension tree (manifest.json not found)"

# The manifest is the single source of the extension version (the release workflow checks its tag
# against it). --bump rewrites that one line in place, keeping the rest of the file untouched.
if [ -n "$bump" ]; then
  [ -z "$version" ] || die "--bump and --version cannot be used together"
  case "$bump" in patch|minor|major) ;; *) die "--bump takes patch, minor or major" ;; esac
  node - manifest.json "$bump" <<'JS'
const fs = require('fs');
const [file, part] = process.argv.slice(2);
const text = fs.readFileSync(file, 'utf8');
const match = text.match(/^  "version": "(\d+)\.(\d+)\.(\d+)"/m);
if (!match) { console.error('publish: no top-level "version": "X.Y.Z" in manifest.json'); process.exit(1); }
let [major, minor, patch] = match.slice(1).map(Number);
if (part === 'major') { major += 1; minor = 0; patch = 0; }
else if (part === 'minor') { minor += 1; patch = 0; }
else { patch += 1; }
// Each part is one digit: a part that reaches 10 carries into the part before it.
if (patch > 9) { patch = 0; minor += 1; }
if (minor > 9) { minor = 0; major += 1; }
const next = `${major}.${minor}.${patch}`;
fs.writeFileSync(file, text.replace(match[0], `  "version": "${next}"`));
console.log(`manifest.json version ${match[0].match(/"(\d[\d.]*)"$/)[1]} -> ${next}`);
JS
fi

if [ -z "$version" ]; then
  version="$(node -p "require('./manifest.json').version")"
fi
# Each part is a single digit, so the sequence runs 0.2.8, 0.2.9, 0.3.0 and never 0.2.10.
[[ "$version" =~ ^[0-9]\.[0-9]\.[0-9]$ ]] ||
  die "version '$version' must be X.Y.Z with each part 0-9 (after 0.2.9 comes 0.3.0, never 0.2.10)"
[[ "$firefox_id" =~ ^[^@[:space:]]+@[^@[:space:]]+$ ]] || die "firefox id '$firefox_id' must look like name@domain"

# Everything the extension loads at runtime. Keep this list in sync with manifest.json.
files=(
  manifest.json
  background.js
  content.js
  popup.html
  popup.js
  icons/16.png
  icons/32.png
  icons/48.png
  icons/128.png
  adapters
)

for f in "${files[@]}"; do
  [ -e "$f" ] || die "missing $f"
done

mkdir -p "$out"
# Only the stores being built are cleared, so `--chrome` never drops the Firefox package of the same
# version and `--firefox` never drops the Chrome one.
if [ "$build_chrome" -eq 1 ]; then
  rm -rf "$out/shellbridge-chrome-$version"
  rm -f "$out/shellbridge-chrome-$version.zip"
fi
if [ "$build_firefox" -eq 1 ]; then
  rm -rf "$out/shellbridge-firefox-$version"
  rm -f "$out/shellbridge-firefox-$version.zip"
fi

stage() {
  local dest="$1"
  mkdir -p "$dest/icons"
  for f in "${files[@]}"; do
    case "$f" in
      icons/*) cp "$f" "$dest/icons/" ;;
      *) if [ -d "$f" ]; then cp -R "$f" "$dest/"; else cp "$f" "$dest/"; fi ;;
    esac
  done
}

# The Chrome Web Store rejects a manifest "key". The key only pins the extension ID for sideloaded builds,
# so it is removed from the staged Chrome package. Args: stagedir
strip_manifest_key_for_chrome() {
  node - "$1/manifest.json" <<'JS'
const fs = require('fs');
const file = process.argv[2];
const m = JSON.parse(fs.readFileSync(file, 'utf8'));
delete m.key;
fs.writeFileSync(file, JSON.stringify(m, null, 2) + '\n');
JS
}

# Adds the keys Firefox requires to a staged manifest. Args: stagedir
adapt_manifest_for_firefox() {
  node - "$1/manifest.json" "$firefox_id" <<'JS'
const fs = require('fs');
const [file, firefoxId] = process.argv.slice(2);
const m = JSON.parse(fs.readFileSync(file, 'utf8'));

// Firefox has no service workers. An event page (background.scripts) replaces them, and the
// scripts are classic, so "type" must go. The listeners in background.js are all registered at
// top level, which is what an event page requires.
if (!m.background || !m.background.service_worker) {
  console.error('adapt_manifest_for_firefox: expected a background.service_worker');
  process.exit(1);
}
// log.js and protocol.js carry the helpers background.js reads from globalThis; they must run first.
m.background = { scripts: ['adapters/log.js', 'adapters/protocol.js', m.background.service_worker] };

m.browser_specific_settings = {
  gecko: {
    id: firefoxId,
    // 142 is the first Firefox for Android release that accepts data_collection_permissions;
    // a lower minimum makes AMO reject the package.
    strict_min_version: '142.0',
    data_collection_permissions: { required: ['none'] },
  },
};

fs.writeFileSync(file, JSON.stringify(m, null, 2) + '\n');
JS
}

# Validates a staged build: every path the manifest references exists, and every JS file parses.
# Args: stagedir label
check_stage() {
  local dir="$1" label="$2"
  node - "$dir" "$label" <<'JS'
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { spawnSync } = require('child_process');
const [dir, label] = process.argv.slice(2);
const fail = (msg) => { console.error(`${label}: ${msg}`); process.exit(1); };

const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
const refs = new Set();
const add = (p) => { if (typeof p === 'string') refs.add(p); };
const addIcons = (icons) => { if (icons) Object.values(icons).forEach(add); };

add(manifest.background?.service_worker);
(manifest.background?.scripts || []).forEach(add);
add(manifest.action?.default_popup);
add(manifest.action?.default_icon);
addIcons(manifest.action?.default_icon);
addIcons(manifest.icons);
for (const cs of manifest.content_scripts || []) (cs.js || []).forEach(add);
if (manifest.options_page) add(manifest.options_page);

for (const ref of refs) {
  if (!fs.existsSync(path.join(dir, ref))) fail(`manifest references missing file: ${ref}`);
}

// Every shipped .js must at least parse as a classic script.
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => {
  const p = path.join(d, e.name);
  return e.isDirectory() ? walk(p) : (e.name.endsWith('.js') ? [p] : []);
});
for (const file of walk(dir)) {
  const source = fs.readFileSync(file, 'utf8');
  try {
    new vm.Script(source, { filename: file });
  } catch (error) {
    fail(`${path.relative(dir, file)}: ${error.message}`);
  }
}

if (!manifest.name || !manifest.version) fail('manifest missing name or version');
if (manifest.manifest_version !== 3) fail('manifest_version must be 3');
if (label.includes('firefox') && !manifest.browser_specific_settings?.gecko?.id) {
  fail('firefox build missing browser_specific_settings.gecko.id');
}
console.log(`${label}: manifest ok (${refs.size} references, version ${manifest.version})`);
JS
}

zip_stage() {
  local dir="$1" archive="$2"
  [ -f "$archive" ] && rm -f "$archive"
  # -X drops mtimes and extra attributes so the archive is reproducible for a given tree.
  (cd "$dir" && zip -qrX "$archive" . -x '*.DS_Store' '__MACOSX/*')
  echo "  -> $archive ($(du -h "$archive" | cut -f1))"
}

# Refreshes the fixed load-unpacked directory after a Chrome build. Its name must not carry the
# version: Chrome derives an unpacked extension's ID from its path, so renaming it would break the
# native-messaging allowlist entry that pins that ID. Args: stagedir
unpacked_chrome="$out/shellbridge-chrome-0.2.5"
refresh_unpacked_chrome() {
  local src="$1" next="$unpacked_chrome.new"
  # A build of exactly that version is staged at the same path already.
  [ "$src" != "$unpacked_chrome" ] || { echo "  -> $unpacked_chrome (unpacked, built in place)"; return; }
  # Copy first, then swap, so a browser holding files in the live directory never leaves it partial.
  rm -rf "$next"
  cp -R "$src" "$next"
  rm -rf "$unpacked_chrome" ||
    die "cannot replace $unpacked_chrome (close Chrome if the extension is loaded from it); new copy left in $next"
  mv "$next" "$unpacked_chrome"
  echo "  -> $unpacked_chrome (unpacked, refreshed)"
}

if [ "$build_chrome" -eq 1 ]; then
  dir="$out/shellbridge-chrome-$version"
  echo "chrome  stage $dir"
  stage "$dir"
  strip_manifest_key_for_chrome "$dir"
  check_stage "$dir" "chrome"
  zip_stage "$dir" "$out/shellbridge-chrome-$version.zip"
  refresh_unpacked_chrome "$dir"
  # A build of exactly the unpacked version stages into that same directory, so it must survive.
  if [ "$keep" -eq 0 ] && [ "$dir" != "$unpacked_chrome" ]; then rm -rf "$dir"; fi
fi

if [ "$build_firefox" -eq 1 ]; then
  dir="$out/shellbridge-firefox-$version"
  echo "firefox stage $dir"
  stage "$dir"
  adapt_manifest_for_firefox "$dir"
  check_stage "$dir" "firefox"
  zip_stage "$dir" "$out/shellbridge-firefox-$version.zip"
  [ "$keep" -eq 1 ] || rm -rf "$dir"
fi

echo
echo "done. Packages in $out"
ls -1 "$out"/*.zip
