#!/usr/bin/env bash
set -euo pipefail
container=b70-qwen4-xe-vision
if [[ ${1:-} == --stop-vision ]]; then
  if docker container inspect "$container" >/dev/null 2>&1; then
    exec docker stop --time 8 "$container"
  fi
  exit 0
fi

binary=${1:?Supply the xe-serve binary}
checkpoint=${2:?Supply the XeBit4 checkpoint}
kernels=${3:?Supply the Xe2 kernel directory}
context=${4:?Supply the qualified context length}
end=$(TZ=Europe/Berlin date -d 'today 22:45' +%s)
seconds=$((end - $(date +%s)))
(( seconds > 0 )) || exit 1
decoder=( "$binary" serve --model "$checkpoint" --kernels "$kernels"
  --host 127.0.0.1 --port 8081 --served-model-name Qwen4-35B-A3B-XeBit4 \
  --device 0 --max-seq "$context" --ngram-residency nvme --prefix-cache-mb 2048 --no-update-check )
if [[ ${5:-} == --native-dflash ]]; then
  decoder+=( --dflash "${6:?Supply the DFlash-2 checkpoint}" --dflash-k 7 --max-concurrent 2 --prefill-chunk 1536 )
  if [[ -n ${7:-} ]]; then decoder+=( --vision-weights "$7" ); fi
  exec timeout --foreground --signal=TERM --kill-after=30 "$seconds" "${decoder[@]}"
fi
decoder+=( --max-concurrent 1 --prefill-chunk 2048 --mtp-k 2 )
if (( $# == 4 )); then
  exec timeout --foreground --signal=TERM --kill-after=30 "$seconds" "${decoder[@]}"
fi

encoder_script=${5:?Supply the XPU vision encoder}
encoder_weights=${6:?Supply the original Qwen4 vision checkpoint}
transformers=${7:?Supply the pinned Transformers source directory}
runtime=${RUNTIME_DIRECTORY:?Start the vision recipe through its systemd unit}
repo=$(cd -- "$(dirname -- "$0")/.." && pwd)
export XE_QWEN4_VISION_SOCKET="$runtime/encoder.sock"
rm -f -- "$XE_QWEN4_VISION_SOCKET"
encoder_pid=
decoder_pid=
cleanup() {
  trap - EXIT INT TERM
  if [[ -n "$decoder_pid" ]]; then
    kill -TERM "$decoder_pid" 2>/dev/null || true
    wait "$decoder_pid" 2>/dev/null || true
  fi
  if [[ -n "$encoder_pid" ]]; then
    docker stop --time 8 "$container" >/dev/null 2>&1 || true
    wait "$encoder_pid" 2>/dev/null || true
  fi
  rm -f -- "$XE_QWEN4_VISION_SOCKET"
}
trap cleanup EXIT
trap 'exit 0' INT TERM

timeout --foreground --signal=TERM --kill-after=15 "$seconds" \
  docker run --rm --init --pull=never --network none --name "$container" \
    --device /dev/dri/renderD128 --user "$(id -u):$(id -g)" --shm-size=128m \
    -e PYTHONPATH=/transformers -e HF_HUB_OFFLINE=1 -e OMP_NUM_THREADS=2 -e MKL_NUM_THREADS=2 \
    -v "$encoder_script:/encoder.py:ro" -v "$encoder_weights:/weights:ro" \
    -v "$transformers:/transformers:ro" -v "$repo/text-engine/config/qwen4:/recipe:ro" \
    -v "$runtime:/run/encoder" --entrypoint /opt/venv/bin/python \
    sha256:0d50eb0248a277b6fc5e80426184d97fd0e183a3c003301ed760d93ff715c16a \
    -u /encoder.py /weights /recipe/processor_config.json /run/encoder/encoder.sock &
encoder_pid=$!
for attempt in $(seq 1 90); do
  [[ -S "$XE_QWEN4_VISION_SOCKET" ]] && break
  kill -0 "$encoder_pid" || exit 1
  sleep 1
done
test -S "$XE_QWEN4_VISION_SOCKET"
seconds=$((end - $(date +%s)))
(( seconds > 0 )) || exit 1
timeout --foreground --signal=TERM --kill-after=30 "$seconds" "${decoder[@]}" &
decoder_pid=$!
wait -n "$encoder_pid" "$decoder_pid"
