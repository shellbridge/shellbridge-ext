#!/usr/bin/env bash
# Regenerates the extension icons shipped in ../icons from the masters in icons/.
#
#   bash publish/icons.sh
#
# icons/icon-wide.png  (1024px) is the full robot/bridge/terminal strip and is used for 48/128.
# icons/icon-small.png (1024px) is the terminal window and is used for 16/32, where the strip is
# unreadable. The brand source artwork lives at ../icons/logo.png and is not shipped.
#
# Requires python3 with Pillow (WSL: sudo apt install python3-pil).
set -euo pipefail
cd "$(dirname "$0")"

python3 - <<'PY'
from PIL import Image

pairs = [(16, "icon-small.png"), (32, "icon-small.png"), (48, "icon-wide.png"), (128, "icon-wide.png")]
for size, master in pairs:
    im = Image.open(f"icons/{master}").convert("RGBA")
    # Downscale in premultiplied space so the light frame lines do not pick up a dark fringe,
    # then write PNG32 (the format both stores expect for icons).
    im.resize((size, size), Image.LANCZOS).convert("RGBA").save(f"../icons/{size}.png", optimize=True)
    print(f"{size}x{size} <- icons/{master}")
PY
