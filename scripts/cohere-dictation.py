#!/usr/bin/python3
"""CPU CrispASR adapter for the Observatory's two dictation commands."""

import argparse
import json
import os
import subprocess
import tempfile
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=['transcribe', 'stream'])
    parser.add_argument('audio', type=Path, nargs='?')
    parser.add_argument('--model', type=Path, required=True)
    parser.add_argument('--device', choices=['cpu'], required=True)
    parser.add_argument('--language', required=True)
    parser.add_argument('--format', choices=['text'])
    parser.add_argument('--no-warmup', action='store_true')
    args = parser.parse_args()
    if args.command == 'transcribe' and args.audio is None:
        parser.error('transcribe requires a WAV recording')

    root = Path(__file__).resolve().parents[1]
    binary = root / 'bin/crispasr'
    vad = (root / 'models/ggml-silero-v6.3.0.bin').resolve(strict=True)
    model = args.model.resolve(strict=True)
    language = args.language.split('-', 1)[0].lower()
    threads = os.environ.get('OMP_NUM_THREADS', '4')
    env = {**os.environ, 'OPENBLAS_NUM_THREADS': threads, 'LD_LIBRARY_PATH': str(root / 'lib')}
    cpu = [str(binary), '--no-gpu', '--no-prints', '--threads', threads]
    decode = [*cpu, '--backend', 'cohere_v2', '--model', str(model), '--language', language,
              '--no-warmup', '--transcript-mode', 'verbatim']
    vad_options = ['--vad-model', str(vad), '--vad-min-speech-duration-ms', '160']

    if args.command == 'stream':
        os.execve(binary, [*decode, '--stream', '--stream-json', '--stream-step', '800',
                          '--stream-length', '12000', '--stream-final-on-silence-ms', '900',
                          '--stream-utterance-max-sec', '30', '--vad', *vad_options], env)

    audio = args.audio.resolve(strict=True)
    # Gate silence while preserving the original PCM and its context for the final pass.
    with tempfile.TemporaryDirectory(prefix='cohere-vad-') as temporary:
        segments_path = Path(temporary) / 'segments.json'
        subprocess.run([*cpu, *vad_options, '--vad-export-raw', str(segments_path),
                        '--file', str(audio)], check=True, timeout=8, env=env)
        segments = json.loads(segments_path.read_text())['crispasr_vad']['slices']
    if segments:
        os.execve(binary, [*decode, '--file', str(audio), '--no-timestamps'], env)


if __name__ == '__main__':
    main()
