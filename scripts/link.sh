#!/usr/bin/env bash
# Two computers in one, for measuring: a network of the given kind lies between them, made by the kernel (its own
# TCP, so opening a connection and its slow start cost what they cost outside). Linux, without any special rights,
# and nothing outside of it changes.
#   scripts/link.sh "RTT_MS DOWN_MBIT UP_MBIT" COMMAND…
# COMMAND runs on the near computer. `$THERE command…` runs one on the far computer, which the near one reaches as
# 10.9.0.2 through that network, and as 10.9.1.2 through a cable without delay. A phone outside: "80 10 5".
set -euo pipefail
if [ -z "${LINK_INSIDE:-}" ]; then
  LINK_INSIDE=1 exec unshare --user --map-current-user --keep-caps --net --kill-child bash "$0" "$@"
fi
unset LINK_INSIDE
read -r rtt down up <<<"$1"
shift
unshare --net sleep infinity &
far=$!
trap 'kill "$far"' EXIT
until [ "$(readlink "/proc/$far/ns/net")" != "$(readlink /proc/self/ns/net)" ]; do sleep 0.01; done
export THERE="nsenter --target $far --net"
ip link set lo up
$THERE ip link set lo up
for i in 0 1; do
  ip link add "near$i" type veth peer name "far$i"
  ip link set "far$i" netns "$far"
  ip addr add "10.9.$i.1/24" dev "near$i"
  $THERE ip addr add "10.9.$i.2/24" dev "far$i"
  # One packet at a time, as on a real line: otherwise 64 KB travel as one.
  ip link set "near$i" gso_max_segs 1 up
  $THERE ip link set "far$i" gso_max_segs 1 up
done
half=$(awk -v r="$rtt" 'BEGIN { printf "%.3f", r / 2 }')
tc qdisc add dev near0 root netem delay "${half}ms" rate "${up}mbit"
$THERE tc qdisc add dev far0 root netem delay "${half}ms" rate "${down}mbit"
"$@"
