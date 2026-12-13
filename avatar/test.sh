#!/bin/sh
# Rig self-check, then an end-to-end check: render a synthetic "person turning in place" video, scan it, and assert the
# mesh came out the figure's shape (tall and narrow), not the textured room behind it.
set -eu
cd "$(dirname "$0")"
node rig_test.mjs
node holes_test.mjs
node game_test.mjs
node physics_test.mjs
node fit_room_test.mjs
node relay_test.mjs
node signal_test.mjs
swiftc -O scan.swift -o scan
swift make_test_video.swift test_out/turntable.mov
./scan test_out/turntable.mov test_out 60 reduced 2>/dev/null | tr '\r' '\n' | grep -E '^(wrote|warning|note|error|trimmed|frame [0-9]+ rejected)' || true

obj=$(ls test_out/obj/*.obj)
awk '/^v /{n++; for(i=2;i<=4;i++){if(n==1||$i<lo[i])lo[i]=$i; if(n==1||$i>hi[i])hi[i]=$i}}
END{
  x=hi[2]-lo[2]; y=hi[3]-lo[3]; z=hi[4]-lo[4]
  printf "%d vertices, extent x=%.3f y=%.3f z=%.3f\n", n, x, y, z
  # A standing figure is taller than it is wide or deep; the room failure is wide and flat.
  # ponytail: a smoke test. The synthetic figure only reconstructs the room when masking is off
  # entirely; the real-footage failure (person wrapped in the door behind them) does not happen
  # on synthetic video, so check new masking changes on a real video in the viewer.
  if (n < 1000 || y <= x || y <= z) { print "FAIL: mesh is not figure-shaped"; exit 1 }
  print "PASS"
}' "$obj"
echo "view it: python3 server.py, then open http://localhost:8000/viewer.html?obj=$obj"
echo "animation check (browser): with the server running, open http://localhost:8000/retarget_check.html"
