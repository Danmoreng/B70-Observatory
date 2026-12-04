#!/usr/bin/env bash
# Qualified Intel INT4 experts, host-resident FP8 PLE and two-token MTP.
set -euo pipefail
checkpoint=$(realpath -- "${1:?Supply the local Qwen4 checkpoint directory}")
recipe=$(cd -- "$(dirname -- "$0")/.." && pwd)
end=$(TZ=Europe/Berlin date -d 'today 22:45' +%s)
seconds=$((end - $(date +%s)))
(( seconds > 0 )) || exit 1
exec timeout --foreground --signal=TERM --kill-after=30 "$seconds" \
  docker run --rm --init --pull=never --name "${B70_QWEN4_CONTAINER:-b70-qwen4-vllm}" \
  --device /dev/dri/renderD128 --shm-size=1g \
  -e HF_HUB_OFFLINE=1 -e TOKENIZERS_PARALLELISM=false -e VLLM_USE_RUST_FRONTEND=0 \
  -e MALLOC_ARENA_MAX=2 -e MALLOC_TRIM_THRESHOLD_=131072 -e OMP_NUM_THREADS=2 -e MKL_NUM_THREADS=2 \
  -e PYTORCH_ALLOC_CONF=pinned_max_round_threshold_mb:1024 \
  -v "$checkpoint:/weights:ro" -v "$recipe/text-engine/config/qwen4:/recipe:ro" -v qwen4-b70-triton:/root/.triton \
  -p "127.0.0.1:${B70_QWEN4_PORT:-8081}:8000" --entrypoint /bin/bash \
  sha256:0d50eb0248a277b6fc5e80426184d97fd0e183a3c003301ed760d93ff715c16a \
  -ec 'mkdir /tmp/model
    ln -s /weights/*.safetensors /weights/*.index.json /weights/config.json /weights/generation_config.json /tmp/model/
    ln -s /weights/tokenizer-compat/* /tmp/model/
    ln -s /recipe/processor_config.json /tmp/model/
    exec vllm "$@"' -- serve /tmp/model --served-model-name Qwen4-35B-A3B --host 0.0.0.0 --port 8000 \
  --dtype bfloat16 --tokenizer-mode hf \
  --max-num-seqs 1 --max-model-len 196608 --max-num-batched-tokens 256 \
  --kv-cache-memory-bytes 5167382528 --enable-prefix-caching \
  --limit-mm-per-prompt '{"image":1024,"video":0}' --skip-mm-profiling --mm-processor-cache-gb 0 \
  --mm-processor-kwargs '{"size":{"shortest_edge":65536,"longest_edge":1048576}}' \
  --enable-prompt-tokens-details --enable-per-request-metrics \
  --reasoning-parser qwen4 --tool-call-parser qwen4 --enable-auto-tool-choice \
  --compilation-config '{"cudagraph_mode":"FULL_DECODE_ONLY","cudagraph_capture_sizes":[3],"max_cudagraph_capture_size":3}' \
  --speculative-config '{"method":"mtp","num_speculative_tokens":2}'
