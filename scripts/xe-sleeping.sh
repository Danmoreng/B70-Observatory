#!/bin/bash
# Admit only the idle driver context of the selected systemd service.
# Print its PID for the image worker's exclusive render-node check.
set -euo pipefail
unit=b70-qwen4-xe-serve.service
case $(systemctl --user show -p ActiveState --value "$unit") in
  inactive|failed) exit 0 ;;
  active) ;;
  *) exit 1 ;;
esac
pid=$(systemctl --user show -p MainPID --value "$unit")
[[ "$pid" =~ ^[1-9][0-9]*$ ]]
curl -fsS --max-time 3 http://127.0.0.1:8081/v1/residency |
  jq -e '.model=="Qwen4-35B-A3B-XeBit4" and .state=="sleeping"' >/dev/null
# Level Zero may retain released buffers until its background cleanup runs.
# Fail closed on missing accounting or more than 3 GiB of residual VRAM.
awk '/^drm-total-vram0:/ {
  if ($2 !~ /^[0-9]+$/ || ($2 != 0 && $3 != "KiB")) exit 1
  total += $2
  seen++
} END { if (!seen || total > 3*1024*1024) exit 1 }' /proc/"$pid"/fdinfo/*
[[ $(systemctl --user show -p MainPID --value "$unit") == "$pid" ]]
echo "$pid"
