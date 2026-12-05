#!/usr/bin/env bash
set -euo pipefail
binary=${1:?Supply the xe-serve binary}
checkpoint=${2:?Supply the XeBit4 checkpoint}
kernels=${3:?Supply the Xe2 kernel directory}
context=${4:?Supply the qualified context length}
end=$(TZ=Europe/Berlin date -d 'today 22:45' +%s)
seconds=$((end - $(date +%s)))
(( seconds > 0 )) || exit 1
exec timeout --foreground --signal=TERM --kill-after=30 "$seconds" \
  "$binary" serve --model "$checkpoint" --kernels "$kernels" \
  --host 127.0.0.1 --port 8081 --served-model-name Qwen4-35B-A3B-XeBit4 \
  --device 0 --max-seq "$context" --max-concurrent 1 --prefill-chunk 2048 \
  --mtp-k 2 --ngram-residency nvme --prefix-cache-mb 2048 --no-update-check
