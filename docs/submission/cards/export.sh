#!/bin/sh
# Export every card of index.html as a 1920x1080 PNG into png/ (for the video edit and the
# Devpost gallery). Needs Google Chrome or Chromium; set CHROME to override the binary.
set -eu
cd "$(dirname "$0")"
CHROME=${CHROME:-}
if [ -z "$CHROME" ]; then
  for c in "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" google-chrome chromium chromium-browser; do
    if command -v "$c" >/dev/null 2>&1 || [ -x "$c" ]; then CHROME=$c; break; fi
  done
fi
[ -n "$CHROME" ] || { echo "export.sh: Chrome/Chromium not found (set CHROME=...)" >&2; exit 1; }
mkdir -p png
# card number : file name : reveal step (the problem card is exported with all four lines shown,
# and once per step, 03-problem-1..3, so the video edit can reveal them one by one)
for spec in 1:01-title:0 2:02-stat:0 3:03-problem-1:1 3:03-problem-2:2 3:03-problem-3:3 3:03-problem:4 4:04-recap:0 5:05-architecture:0 6:06-privacy:0 7:07-end:0; do
  n=${spec%%:*}; rest=${spec#*:}; name=${rest%%:*}; step=${rest#*:}
  "$CHROME" --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=1 \
    --window-size=1920,1080 --screenshot="png/$name.png" \
    "file://$PWD/index.html?export&card=$n&step=$step" >/dev/null 2>&1
  echo "png/$name.png"
done
