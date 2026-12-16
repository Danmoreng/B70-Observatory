# B70 Observatory

A local coding-agent workstation for the Intel Arc Pro B70. The GPU alternates between the selected text model and [XE Imagen](https://github.com/Danmoreng/xe-imagen). Studio and Gallery use the same frontend, queue and image library as the native XE server.

| Directory | What runs there |
| --- | --- |
| `dashboard/` | Observatory web UI, authenticated gateway, GPU scheduler, image Studio, coding runner and service installers |
| `diffusion-desk/` | [Legacy standalone ComfyUI web workspace](diffusion-desk/docs/COMFYUI_WEB.md), Vue frontend and Node adapter |
| `chat-ui/` | Optional separate Hugging Face Chat UI launcher with a persistent MongoDB volume |
| `pi/` | Pinned Pi coding-agent package and lockfile |
| `third_party/agent-workspace-linux/` | Headless desktop implementation used inside the agent sandbox |
| `text-engine/` | Direct XPU source build, EXL3 profile, bounded transfers, 180 W power control and RAM prefix cache |
| `image-engine/` | Legacy ComfyUI installer and standalone H3 assets |

The runner creates isolated worktrees and starts Pi through the gateway. Its desktop tools launch a private graphical session, inspect screenshots and drive applications in that session. The browser and desktop runtimes are read-only mounts. Keep the project checkout in a dedicated projects directory because the installer uses its parent as the allowed projects root.

The Qwen3.8 text engine uses a 12 GiB host cache. Up to 8 GiB can survive an engine switch in a separate, swap-disabled RAM service. At image startup it drops the least recently used blocks until 25 GiB is available or the cache is empty. During image generation, a dip below 10 GiB releases older blocks toward 11 GiB of headroom in batches of about 256 MiB per pressure check. Below 7 GiB all remaining pages become kernel-reclaimable, and below 5 GiB the service clears the cache. Returning to text verifies surviving blocks before reuse.

Pi Durable keeps images in their original conversation turns and compacts the conversation when the model context fills. The Qwen3.8 engine retains a recurrent-state checkpoint every 7,168 tokens so a later observation can reuse the preceding text.

Observatory's Pi and web clients use an explicit output limit as a budget for the answer or tool call. For example, `max_tokens=2000` with medium reasoning reserves up to 10,192 completion tokens, including up to 8,192 for thinking. After the closing thinking marker, the scheduler allows at most 2,000 more tokens. The engine applies its 16,384-token output ceiling to the visible allowance. It shortens the thinking budget when the tokenized prompt leaves less room in the model context. Other clients can select this mode with the `x-b70-output-budget: visible` header. Use `x-b70-output-budget: total` at the gateway for the standard combined limit. A request without an explicit limit keeps the 16,384-token default.

In the November 18 measurements with the earlier grouped screenshot transport, six isolated pairs of agent requests on the reference B70 at 180 W reused 172,032 of 228,655 tokens in their second prompts. The summed time to first token fell from 141.4 s to 37.6 s compared with the preceding runner and engine settings. On three code-review fixtures with two seeds each, separating the visible budget produced six correct lists at a 2,048-token limit. The combined limit produced four correct lists and two empty answers. Two replies in each group matched strict JSON.


## Install on a B70 workstation

The reference stack targets x86-64 Arch Linux, systemd, the Intel xe driver and a 32 GB B70. Use a regular account with Docker and render-device access. Install Git, Python 3.12, Node.js 24 and npm, Bubblewrap, Bash, curl, jq, GNU core utilities, GCC/G++, GnuPG, CMake, Ninja, libarchive, and the Rust toolchain pinned in `dashboard/ops/desktop/build.sh`. Provide Chrome under `/opt/google/chrome` or use `--browser-root` with a separate Chrome installation. The packaged Chromium runtime is used for desktop browsing. Allow disk space for Docker build stages and model downloads. The three image weights alone use about 38 GB.

Use this checkout as the source for the services and release builds. Keep credentials, host settings and writable application state in private directories outside Git. The following commands use the same shell variables throughout the installation.

```bash
b70_config="${XDG_CONFIG_HOME:-$HOME/.config}/b70-observatory"
b70_state="${XDG_STATE_HOME:-$HOME/.local/state}/b70-observatory/dashboard"
install -d -m 700 "$b70_config" "$b70_state"
```

### 1. Build the text engine

From `text-engine/`, build the direct XPU image. The build verifies the locked sources and native libraries and writes a receipt with the resulting image ID. The reference system's qualified Docker image is identified in the repository by digest. A fresh source build has its own ID and runtime status.

```bash
python3 scripts/build-engine.py --tag local/b70-observatory:direct-xpu --output .work/direct-xpu
install -m 600 .env.example "$b70_config/text.env"
sed -i 's|^VLLM_IMAGE=.*|VLLM_IMAGE=local/b70-observatory:direct-xpu|' "$b70_config/text.env"
printf 'B70_BUILD_RECEIPT=%s\n' "$PWD/.work/direct-xpu/build.json" >> "$b70_config/text.env"
export B70_BUILD_RECEIPT="$PWD/.work/direct-xpu/build.json"
./scripts/download-model.sh
```

The build and agent scheduler inherit the reference work window in Europe/Berlin. Start a full text-image build early enough for the three-hour build allowance. The repository does not install a host shutdown timer.

The power helper discovers the B70 through sysfs. If multiple cards match, set `RENDER_NODE` to the intended render device. Give the service account permission to write the B70 power limit using the scoped rule in `text-engine/systemd/80-b70-power.rules`, then run:

```bash
./scripts/set-power-limit.py
set -a
source "$b70_config/text.env"
set +a
python3 scripts/run-server-exl3.py --check-only
./scripts/install-user-service.sh --env-file "$b70_config/text.env"
curl -fsS http://127.0.0.1:8081/health
```

Wait for model loading before checking health. On a machine that already has the exact qualified image, keep its matching tag in `text.env` and omit the build receipt. Both paths check the checkpoint files and serving configuration.

### 2. Prepare the image engine and sandbox runtimes

Before building the sandbox desktop, install the [signing keyrings for its pinned packages](dashboard/ops/desktop/README.md).

Install [XE Imagen](https://github.com/Danmoreng/xe-imagen) with the Studio mount support and Ideogram 4.6 Dev. Register it as the user unit `xe-imagen.service` on `127.0.0.1:8147` with `--isolate --preload none`. Keep GPU admission under the Observatory scheduler. The server stays up for browsing after the worker unloads. Use CPU gallery indexing on a shared GPU. Do not start a second ComfyUI worker.

In **Hybrid** mode, the workspace chat and coding agents receive `generate_image`. The tool accepts a plain `prompt` or a prompt plus an Ideogram `layout`. The server uses the prompt as the scene description, checks coordinates in [top, left, bottom, right] order on a 0–1000 grid and saves the composition for editing in Studio. Agent renders appear in the shared XE gallery. A sample call follows.

```json
{
  "prompt": "A cream travel poster with a navy headline over an orange sun",
  "sizeId": "portrait-quick",
  "layout": {
    "style": "art_style", "art_style": "screen print", "background": "cream paper",
    "elements": [
      {"type": "text", "text": "OSLO", "desc": "bold navy lettering", "bbox": [70,100,260,900]},
      {"type": "obj", "desc": "orange sun", "bbox": [350,240,870,760], "color_palette": ["#F87828"]}
    ]
  }
}
```

From the repository root, prepare the runner and dashboard.

```bash

npm ci --prefix pi
cd dashboard
npm ci
python3 ops/browsers/prepare.py
sh ops/desktop/build.sh
python3 ops/memory/prepare.py
npm run build
```

The release build verifies and packages the prepared browser, desktop and memory runtimes alongside the Studio. Run these preparations before the final build to include all three.

### 3. Configure credentials and install the services

From `dashboard/`, generate credentials on the target machine. For local access use loopback. For LAN access substitute the specific interface address and configure trusted HTTPS before transmitting credentials over the network.

```bash
node packages/server/dist/cli/configure-auth.js --host 127.0.0.1 \
  --output "$b70_config/observatory.env" --db-path "$b70_state/observatory.db"
read -rs -p 'Gateway token printed by configure-auth: ' B70_RUNNER_GATEWAY_TOKEN
echo
export B70_RUNNER_GATEWAY_TOKEN
npm run configure:runner -- --project-dir "$PWD" --env-file "$b70_config/observatory.env" \
  --runner-env-file "$b70_config/runner.env" --profile-root "$b70_config/runner-profile"
unset B70_RUNNER_GATEWAY_TOKEN
cd ..
python3 scripts/configure-stack.py --config-dir "$b70_config" --state-dir "$b70_state"

cd dashboard
sudo ./install-observatory.sh --user "$(id -un)" --reuse-runner-config --config-dir "$b70_config" --data-dir "$b70_state"
```

The dashboard serves Studio at `/api/studio/` under its existing browser session checks. The browser never needs a gateway token. In Hybrid mode the scheduler drains text inference before GPU work and restores the selected model afterward. Switch to Studio mode for manual GPU controls.

Open `http://127.0.0.1:8090/`, sign in and select **Hybrid** for agent image requests. Create a project under the configured projects directory. Test a coding task with a desktop preview, then ask the same agent to generate an image and continue the conversation. Studio and the agent share the GPU scheduler. Use one scheduler at a time.

## Updating a running workstation

Commit code in this repository. For a dashboard, Studio or runner change, build the release from that commit and activate it when the workstation is idle. The existing release helper verifies the packaged files, restarts both services and health-checks the result. The previous release remains available for rollback.

```bash
(cd dashboard && npm run typecheck && npm test && npm run build)
python3 scripts/activate-dashboard.py --observatory-db "$b70_state/observatory.db"
```

The text service reads `text.env` from its installed systemd configuration and loads the qualified runtime from `text-engine/` on startup. Run the documented preflight with that environment before restarting an idle text service. Changes to the RAM broker require a separate broker restart, which clears its disposable cache. A changed model image or dependency lock also requires its corresponding build or preparation step.


## Verification and provenance

The public-source dashboard was built and tested with the pinned Pi packages and the reference installation's prepared native desktop, browser and memory artifacts. A complete fresh GPU build and installation on a second machine is a separate qualification step. On the reference runtime, a 4000 × 3000 generation between two text requests retained 8,960 prefix tokens. Time to first token on the continuation was 2.01 seconds with the warm prefix and 5.71 seconds with a cleared cache.

The text engine derives from the [Intel B70 vLLM recipe](https://github.com/Danmoreng/intel-b70-qwen38-vllm). Model weights have their own licensing terms.

### Switch between Inkling and Qwen in the Observatory

On a workstation with the [qualified Inkling recipe](https://github.com/Danmoreng/intel-b70-inkling2-mini-vllm/tree/c1dde8dcf869b6f93d68d12159f15a71c03bfba9) built, install both text profiles with the existing runner idle.

```bash
python3 scripts/install-text-recipes.py --inkling /path/to/inkling2-mini-b70
```

Activate the updated dashboard and runner using the release instructions above. On first installation choose **Settings → Text model → Inkling 2 Mini** and start the selected service if it is off. Inkling is the initial default. Later selections persist across service restarts and login. Autostart in Engine Controls applies to the currently selected recipe at the next login. The text units share the existing loopback vLLM endpoint on port 8081. The Inkling profile enables vision, the optimized prefill kernels, FP8 KV, a 262,144-token context and adaptive DSpark with up to seven proposals at 180 W. The Inkling worker serves up to two requests simultaneously and queues additional arrivals. Pi uses the matching model ID and continues to report runs through the dashboard. In Hybrid mode the scheduler restores the selected text recipe after image work.

On a workstation with the local Qwen4 INT4 / FP8 PLE checkpoint, its compatible tokenizer and the pinned B70 vLLM image, add the third profile before activating the dashboard release:

```bash
python3 scripts/install-text-recipes.py --qwen4 /path/to/checkpoint
```

Select **Qwen4-35B-A3B · INT4 / MTP2** in Settings. It serves one request at a time with a 196,608-token context, INT4 experts on the B70 and the FP8 PLE tables in system memory. The native vision processor scales each image to at most 1,048,576 pixels. Pi receives images from task attachments and tool results through the same gateway as the other profiles.

### Optional GPU handoff with XE Imagen

For single-device Qwen4 served by xe-serve 0.15.0 (97d89f0), apply
[`scripts/xe-serve-residency.patch`](scripts/xe-serve-residency.patch) to the matching
source before building. Use the existing kernel pack, loopback port 8081 and at
least two concurrent slots. Give the user service an
`EnvironmentFile=%h/.config/b70-observatory/xe-residency.env` with a single
`B70_RESIDENCY_KEY=` line followed by 64 random lowercase hex digits. Keep this
file private (0600) and readable by the Observatory service account.

The gateway probes `GET /v1/residency`. Authenticated local `POST /v1/unload`
refuses concurrent requests and waits for GPU teardown. During image work,
inference and readiness return 503. The listener, tokenizer and Responses
history survive. KV and GPU caches are rebuilt on `POST /v1/load` after the
image worker releases memory. Engines without this API use a service restart.

Keep the image admission checks for the scheduler phase, other units and GPU
locks. Replace just the inactive xe-serve check with
[`scripts/xe-sleeping.sh`](scripts/xe-sleeping.sh). Run it again before worker
launch and allow only the PID it prints in the render-node user list. An
empty result permits no users. Abort on any error. The helper requires
confirmed sleep, a stable service PID and at most 3 GiB of driver allocations.

### Qwen4 with xe-serve

The optional **Qwen4-35B-A3B XeBit4 · xe-serve / MTP2** recipe uses a single Xe2 GPU and the published XeBit4 checkpoint, including the INT8 PLE table. The recipe can serve text with the original XeBit4 files. Its Vision configuration also takes image attachments and Pi tool screenshots. Studio restores the selected text recipe when returning to text.

Build [xe-serve v0.4.2](https://github.com/SergiioB/xe-serve/releases/tag/v0.4.2) with `scripts/xe-serve-observatory.patch` applied in the xe-serve checkout. The patch supplies the tokenizer count and request gauges used when sizing Pi's context and draining the engine. With the built binary, its Xe2 kernels and the matching Level Zero runtime installed, register the local recipe while the runner is idle.

```bash
python3 scripts/install-text-recipes.py \
  --xe-serve /path/to/xe-serve \
  --xe-kernels /path/to/kernels \
  --xe-library-dir /path/to/level-zero/lib \
  --xe-checkpoint /path/to/Qwen4-35B-A3B-XeBit4
```

Use `--xe-context` for a different verified context length. Activate the dashboard and runner, then select the recipe in Settings. Its HTTP listener uses the shared loopback port 8081.

For [upstream xe-serve v0.7.1](https://github.com/SergiioB/xe-serve/releases/tag/v0.7.1), use the matching release kernel pack and a qualified Level Zero runtime. Add `--xe-dflash /path/to/drafter --xe-upstream-dflash` and pass the Qwen4 BF16 vision sidecar with `--xe-vision-checkpoint /path/to/qwen4_vision.safetensors`. The upstream DFlash-2 configuration serves one inference stream at a time. Observatory queues additional Pi tasks while this recipe is selected.

With an xe-serve build that supports batched DFlash-2 verification, set `--xe-slots 2 --xe-kv-quant int8 --xe-context 327680` to configure the two-slot INT8 KV recipe. The context limit applies to each request, including image tokens and the generated response. Observatory uses the selected slot count when admitting Pi tasks.

With an xe-serve build that supports stateful Responses, set `"responsesContinuation": true` on the XeBit model in the runner's `models.json`. Pi submits new messages and tool results with `previous_response_id` as long as the stored history matches. After a compaction or a missing response, it sends the saved history to seed the next request. Size the gateway's request limit for that full replay.

For a native XE Serve build with two-slot Qwen4 DFlash-2 and the native Observatory endpoints, add `--xe-dflash /path/to/drafter` to the recipe installer. Add `--xe-vision-checkpoint /path/to/bf16-vision-checkpoint` to load the native vision tower in XE Serve. The qualified B70 configuration uses `--xe-context 196608` per slot, a 1,536-token prefill chunk and up to two simultaneous Pi runs. The dashboard reads XE Serve's slot gauges and the runner records phase timings from each task's inference responses.

For Vision, build the additional `qwen4_vision_rope` kernels from the patched checkout. Add `--xe-vision-encoder` with the path to `tools/qwen4_vision_server.py`, `--xe-vision-checkpoint` with the compatible Qwen4 checkpoint containing the BF16 vision weights, and `--xe-vision-transformers` with the source directory of the Qwen4-capable Transformers checkout. The launcher uses the pinned XPU Python image from the vLLM recipe. The encoder runs on the B70 and shares BF16 embeddings with xe-serve through a private Unix socket. Use OpenAI image parts with base64 data URLs.
