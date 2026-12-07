#!/usr/bin/env python3
"""Install a qualified text recipe behind the Observatory's shared loopback endpoint."""
import argparse
import copy
import json
import os
from pathlib import Path
import subprocess
from tempfile import NamedTemporaryFile

ROOT = Path(__file__).resolve().parents[1]
INKLING = 'inkling2-mini-exl3-b70'
QWEN = 'Qwen3.8-27B'
XE_MODEL = 'Qwen4-35B-A3B-XeBit4'


def write(path, text):
    with NamedTemporaryFile(mode='w', dir=path.parent, delete=False) as stream:
        stream.write(text)
        stream.flush()
        os.fsync(stream.fileno())
    Path(stream.name).replace(path)


def unit_path(path):
    if any(c in str(path) for c in '"%$\\\n\r'):
        raise ValueError(f'Unsupported character in systemd path: {path}')
    return '"'+str(path)+'"'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument('--qwen4', type=Path, help='Local Qwen4-35B-A3B Intel INT4 / FP8 PLE checkpoint')
    group.add_argument('--inkling', type=Path, help='Built Intel B70 Inkling recipe checkout')
    group.add_argument('--xe-serve', type=Path, help='Built xe-serve binary with Observatory endpoints')
    parser.add_argument('--xe-checkpoint', type=Path)
    parser.add_argument('--xe-kernels', type=Path)
    parser.add_argument('--xe-library-dir', type=Path)
    parser.add_argument('--xe-context', type=int, default=196608)
    parser.add_argument('--xe-dflash', type=Path, help='Native DFlash-2 drafter')
    parser.add_argument('--xe-upstream-dflash', action='store_true',
                        help='Use the upstream-style xe-serve DFlash-2 and Vision flags')
    parser.add_argument('--xe-slots', type=int, choices=(1, 2), default=1,
                        help='DFlash-2 slots supported by the selected binary')
    parser.add_argument('--xe-kv-quant', choices=('bf16', 'int8'), default='bf16')
    parser.add_argument('--xe-vision-encoder', type=Path)
    parser.add_argument('--xe-vision-checkpoint', type=Path)
    parser.add_argument('--xe-vision-transformers', type=Path)
    parser.add_argument('--config-dir', type=Path, default=Path.home()/'.config/b70-observatory')
    args = parser.parse_args()
    if args.xe_upstream_dflash and not (args.xe_serve and args.xe_dflash):
        parser.error('--xe-upstream-dflash requires --xe-serve and --xe-dflash')
    if not args.xe_upstream_dflash and (args.xe_slots != 1 or args.xe_kv_quant != 'bf16'):
        parser.error('--xe-slots and --xe-kv-quant require --xe-upstream-dflash')
    envfile = args.config_dir/'runner.env'
    lines = envfile.read_text().splitlines()
    env = dict(line.split('=',1) for line in lines if '=' in line and not line.startswith('#'))
    if env.get('B70_RUNNER_UPSTREAM_URL') != 'http://127.0.0.1:8081':
        raise SystemExit('Configure the shared B70 endpoint on loopback port 8081 first.')
    profile = Path(env['B70_RUNNER_PROFILE_ROOT'])/'models.json'
    models = json.loads(profile.read_text())
    entries = models['providers'][env.get('B70_RUNNER_PROVIDER','b70-vllm')]['models']
    qwen = next(m for m in entries if m['id'] == QWEN)
    units = Path(os.environ.get('XDG_CONFIG_HOME',Path.home()/'.config'))/'systemd/user'
    units.mkdir(exist_ok=True,parents=True)
    if args.xe_serve:
        if not (args.xe_checkpoint and args.xe_kernels and args.xe_library_dir):
            parser.error('--xe-serve requires --xe-checkpoint, --xe-kernels and --xe-library-dir')
        if not 32768 <= args.xe_context <= 1048576:
            parser.error('--xe-context must be between 32768 and 1048576 tokens')
        binary, checkpoint, kernels, libs = (
            path.resolve(strict=True) for path in
            (args.xe_serve, args.xe_checkpoint, args.xe_kernels, args.xe_library_dir)
        )
        if not binary.is_file() or not os.access(binary, os.X_OK):
            raise SystemExit(f'Not an executable xe-serve binary: {binary}')
        index = json.loads((checkpoint/'model.safetensors.index.json').read_text())
        for file in {'config.json', 'tokenizer.json', 'ngram_int8_row128.bin', *index['weight_map'].values()}:
            if not (checkpoint/file).is_file():
                raise SystemExit(f'Missing XeBit4 checkpoint artifact: {file}')
        for file in (kernels/'qwen4_ops_bmg_g31.bin', kernels/'qwen4_moe_kernels_bmg_g31.bin', libs/'libze_loader.so.1'):
            if not file.is_file():
                raise SystemExit(f'Missing xe-serve runtime artifact: {file}')
        vision_args = ''
        vision_service = ''
        vision_paths = (args.xe_vision_encoder, args.xe_vision_checkpoint, args.xe_vision_transformers)
        vision = any(vision_paths)
        if args.xe_dflash:
            if args.xe_vision_encoder or args.xe_vision_transformers:
                parser.error('--xe-dflash uses native vision; pass only --xe-vision-checkpoint for vision')
            drafter = args.xe_dflash.resolve(strict=True)
            if not (drafter/'config.json').is_file() or not list(drafter.glob('*.safetensors')):
                raise SystemExit('Missing native DFlash-2 checkpoint artifacts.')
            mode = '--upstream-dflash' if args.xe_upstream_dflash else '--native-dflash'
            vision_args = f' {mode} ' + unit_path(drafter)
            if args.xe_vision_checkpoint:
                weights = args.xe_vision_checkpoint.resolve(strict=True)
                if args.xe_upstream_dflash:
                    if weights.is_dir():
                        weights = weights/'qwen4_vision.safetensors'
                    artifacts = (weights, kernels/'qwen4_vision_bmg_g31.bin')
                else:
                    artifacts = (weights/'config.json', weights/'model.safetensors.index.json',
                                 kernels/'qwen4_vision_encoder_bmg_g31.bin', kernels/'qwen4_vision_rope_bmg_g31.bin')
                for file in artifacts:
                    if not file.is_file():
                        raise SystemExit(f'Missing native xe-serve vision artifact: {file}')
                vision_args += ' ' + unit_path(weights)
        elif vision:
            if not all(vision_paths):
                parser.error('Vision requires --xe-vision-encoder, --xe-vision-checkpoint and --xe-vision-transformers')
            encoder, vision_checkpoint, transformers = (path.resolve(strict=True) for path in vision_paths)
            for file in (
                encoder, vision_checkpoint/'config.json', vision_checkpoint/'model.safetensors.index.json',
                transformers/'transformers/models/qwen4_moe/modeling_qwen4_moe.py',
                kernels/'qwen4_vision_rope_bmg_g31.bin',
            ):
                if not file.is_file():
                    raise SystemExit(f'Missing xe-serve vision artifact: {file}')
            vision_args = ' ' + ' '.join(map(unit_path, (encoder, vision_checkpoint, transformers)))
            vision_service = ('RuntimeDirectory=b70-qwen4-xe-vision\nRuntimeDirectoryMode=0700\n'
                              f"ExecStopPost=/usr/bin/bash {unit_path(ROOT/'scripts/serve-qwen4-xe.sh')} --stop-vision\n")
        source = next((entry for entry in entries if entry['id'] == 'Qwen4-35B-A3B'), None)
        if env.get('B70_RUNNER_TEXT_RECIPES') != '1' or source is None:
            raise SystemExit('Install the existing Qwen4 vLLM recipe before adding xe-serve.')
        entry = copy.deepcopy(source)
        recipe = 'MTP2'
        if args.xe_dflash:
            slots = args.xe_slots if args.xe_upstream_dflash else 2
            recipe = f'DFlash-2 · {slots} slot' + ('s' if slots > 1 else '')
            if args.xe_kv_quant == 'int8':
                recipe += ' · INT8 KV'
        entry.update(id=XE_MODEL, name=f'Qwen4-35B-A3B XeBit4 · xe-serve / {recipe}',
                     contextWindow=args.xe_context, input=['text', 'image'] if vision else ['text'])
        if args.xe_dflash:
            entry['samplingParams'] = {**entry.get('samplingParams', {}), 'top_k': 20, 'top_p': 0.95, 'temperature': 1.0}
        entries[:] = [model for model in entries if model['id'] != XE_MODEL] + [entry]
        conflicts = 'b70-inkling2-vllm.service b70-qwen38-vllm.service b70-qwen4-vllm.service diffusion-desk-comfyui.service'
        runtime_env = ''
        if args.xe_upstream_dflash:
            runtime_env = (f'Environment=B70_XE_DFLASH_SLOTS={args.xe_slots} '
                           f'B70_XE_KV_QUANT={args.xe_kv_quant}\n')
        write(units/'b70-qwen4-xe-serve.service', f"""[Unit]
Description=Qwen4-35B-A3B XeBit4 on Arc Pro B70 via xe-serve
After=network.target {conflicts}
Conflicts={conflicts}

[Service]
Type=exec
Environment={unit_path(f'LD_LIBRARY_PATH={libs}')}
{runtime_env}ExecStartPre={unit_path(ROOT/'text-engine/scripts/set-power-limit.py')}
ExecStart=/usr/bin/bash {unit_path(ROOT/'scripts/serve-qwen4-xe.sh')} {unit_path(binary)} {unit_path(checkpoint)} {unit_path(kernels)} {args.xe_context}{vision_args}
{vision_service}TimeoutStopSec=45
""")
        write(profile, json.dumps(models, indent=2, ensure_ascii=False)+'\n')
        flags = {'B70_RUNNER_XE_SERVE': '1', 'B70_RUNNER_XE_SERVE_VISION': '1' if vision else '0',
                 'B70_RUNNER_XE_SERVE_DFLASH': '1' if args.xe_dflash else '0'}
        slot_flag = 'B70_RUNNER_XE_SERVE_MAX_CONCURRENT'
        if args.xe_upstream_dflash:
            flags[slot_flag] = str(args.xe_slots)
        managed_flags = flags.keys() | {slot_flag}
        write(envfile, '\n'.join([line for line in lines if line.split('=', 1)[0] not in managed_flags]
                                  + [f'{key}={value}' for key, value in flags.items()])+'\n')
        subprocess.run(['systemctl', '--user', 'daemon-reload'], check=True)
        return
    if args.qwen4:
        checkpoint = args.qwen4.resolve(strict=True)
        index = json.loads((checkpoint/'model.safetensors.index.json').read_text())
        for file in {'config.json', 'generation_config.json', 'tokenizer-compat/tokenizer.json',
                     'tokenizer-compat/chat_template.jinja', *index['weight_map'].values()}:
            if not (checkpoint/file).is_file():
                raise SystemExit(f'Missing Qwen4 checkpoint artifact: {file}')
        if env.get('B70_RUNNER_TEXT_RECIPES') != '1':
            raise SystemExit('Install the two-model text selection first.')
        model_id = 'Qwen4-35B-A3B'
        entry = copy.deepcopy(qwen)
        entry.update(id=model_id, name='Qwen4-35B-A3B · Intel INT4 / MTP2',
                     contextWindow=196608, maxTokens=16384, input=['text','image'],
                     thinkingLevelMap={'off':'off','low':'low','medium':'high','high':'high','xhigh':'xhigh'})
        entry.pop('samplingParams', None)
        entry['compat'].pop('thinkingTokenBudgetField', None)
        entries[:] = [m for m in entries if m['id'] != model_id] + [entry]
        write(units/'b70-qwen4-vllm.service', f"""[Unit]
Description=Qwen4-35B-A3B Intel INT4 with vision on Arc Pro B70
After=network.target b70-inkling2-vllm.service b70-qwen38-vllm.service diffusion-desk-comfyui.service
Conflicts=b70-inkling2-vllm.service b70-qwen38-vllm.service diffusion-desk-comfyui.service

[Service]
Type=exec
ExecStartPre={unit_path(ROOT/'text-engine/scripts/set-power-limit.py')}
ExecStart=/usr/bin/bash {unit_path(ROOT/'scripts/serve-qwen4.sh')} {unit_path(checkpoint)}
ExecStop=-/usr/bin/docker stop -t 15 b70-qwen4-vllm
TimeoutStopSec=45
""")
        write(profile,json.dumps(models,indent=2,ensure_ascii=False)+'\n')
        write(envfile,'\n'.join([line for line in lines if not line.startswith('B70_RUNNER_QWEN4=')]
                                 + ['B70_RUNNER_QWEN4=1'])+'\n')
        subprocess.run(['systemctl','--user','daemon-reload'],check=True)
        return
    recipe = args.inkling.resolve()
    unit_path(recipe)
    for file in ['scripts/serve-coding-agent.sh','models/exl3/config.json',
                 '.work/build/inkling2-vllm-fused-bias.so','.work/build/inkling2-exl3-moe-mb32-64.so']:
        if not (recipe/file).is_file():
            raise SystemExit(f'Missing qualified Inkling artifact: {recipe/file}')
    if not any(m['id']==INKLING for m in entries):
        entry = copy.deepcopy(qwen)
        entry.update(id=INKLING,name='Inkling 2 Mini · EXL3 / DSpark',contextWindow=262144)
        entry['compat']['thinkingFormat']='openai'
        entry['compat'].pop('chatTemplateKwargs',None)
        entries.append(entry)
    state = Path(env['B70_RUNNER_STATE_ROOT']).parent/'engine-mode.json'
    write(units/'b70-inkling2-vllm.service',f"""[Unit]
Description=Inkling 2 Mini EXL3 on Intel Arc Pro B70 (adaptive DSpark)
After=network.target b70-qwen38-vllm.service diffusion-desk-comfyui.service
Conflicts=b70-qwen38-vllm.service diffusion-desk-comfyui.service

[Service]
Type=exec
WorkingDirectory={recipe}
Environment=INKLING2_VLLM_PORT=8081 INKLING2_VISION=1 INKLING2_VISION_FUSED_QKV=1 INKLING2_PREFILL_PROFILE=optimized
Environment=INKLING2_MAX_SEQS=2
ExecStartPre={unit_path(ROOT/'text-engine/scripts/set-power-limit.py')}
ExecStart=/usr/bin/bash scripts/serve-coding-agent.sh dspark
ExecStop=-/usr/bin/docker stop -t 15 inkling2-vllm-exl3
TimeoutStopSec=45
""")
    write(units/'b70-observatory-text-boot.service',f"""[Unit]
Description=Start the selected B70 Observatory text recipe
After=network.target

[Service]
Type=oneshot
ExecStart=/usr/bin/python3 {unit_path(ROOT/'scripts/start-selected-text.py')} {unit_path(state)}

[Install]
WantedBy=default.target
""")
    write(profile,json.dumps(models,indent=2,ensure_ascii=False)+'\n')
    updates={'B70_RUNNER_TEXT_RECIPES':'1','B70_RUNNER_MODEL':INKLING}
    write(envfile,'\n'.join([line for line in lines if line.split('=',1)[0] not in updates]
                             +[f'{k}={v}' for k,v in updates.items()])+'\n')
    ctl=['systemctl','--user']
    subprocess.run(ctl+['daemon-reload'],check=True)
    # Transfer the existing autostart preference on first installation.
    if subprocess.run(ctl+['is-enabled','--quiet','b70-qwen38-vllm.service']).returncode==0:
        subprocess.run(ctl+['enable','b70-observatory-text-boot.service'],check=True)
        subprocess.run(ctl+['disable','b70-qwen38-vllm.service'],check=True)

if __name__ == '__main__':
    main()
