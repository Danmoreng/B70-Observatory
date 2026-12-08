import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants } from 'node:fs';
import { createInterface } from 'node:readline';
import type { SpeechInput } from '@observatory/contracts';
import { SpeechAudioError, SpeechBusyError } from './service.js';

const MAX_CHUNK_BYTES = 64_000;
const MAX_RECORDING_BYTES = 120 * 16_000 * 2;
const MAX_TEXT = 16_384;
const IDLE_MS = 8_000;

export class LiveSpeechExpired extends Error {}

export interface LiveSpeech {
  available(): boolean;
  start(language: SpeechInput['language']): string;
  append(id: string, data: string): string;
  stop(id?: string): void;
}

interface Session {
  id: string;
  child: ChildProcessWithoutNullStreams;
  bytes: number;
  finished: string;
  partial: string;
  lastFinal: number;
  idleTimer?: NodeJS.Timeout;
  deadline?: NodeJS.Timeout;
}

export function createLiveSpeech(executable: string, model: string): LiveSpeech {
  let active: Session | undefined;
  function stop(id?: string) {
    if (!active || (id !== undefined && active.id !== id)) return;
    const session = active;
    active = undefined;
    clearTimeout(session.idleTimer);
    clearTimeout(session.deadline);
    session.child.stdin.destroy();
    session.child.kill('SIGKILL');
  }
  function renew(session: Session) {
    clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => stop(session.id), IDLE_MS).unref();
  }

  return {
    available() {
      try {
        accessSync(executable, constants.X_OK);
        accessSync(model, constants.R_OK);
        return true;
      } catch {
        return false;
      }
    },
    start(language) {
      if (active) throw new SpeechBusyError();
      const child = spawn(
        executable,
        ['stream', '--model', model, '--device', 'cpu', '--language', language],
        {
          env: { ...process.env, OMP_NUM_THREADS: '4', NO_COLOR: '1' },
        }
      );
      const id = randomUUID();
      const session: Session = { id, child, bytes: 0, finished: '', partial: '', lastFinal: 0 };
      active = session;
      session.deadline = setTimeout(() => stop(id), 125_000).unref();
      renew(session);
      child.once('error', () => stop(id));
      child.once('exit', () => stop(id));
      child.stdin.once('error', () => stop(id));
      child.stderr.resume();
      const lines = createInterface({ input: child.stdout });
      lines.on('line', (line) => {
        if (active !== session) return;
        let event: { type?: string; utterance_id?: number; text?: string } | null;
        try {
          event = JSON.parse(line);
        } catch {
          return;
        }
        if (
          !event ||
          typeof event.utterance_id !== 'number' ||
          typeof event.text !== 'string' ||
          event.utterance_id <= session.lastFinal
        )
          return;
        const text = event.text.trim().slice(0, MAX_TEXT);
        if (event.type === 'final') {
          session.finished = [session.finished, text].filter(Boolean).join(' ').slice(0, MAX_TEXT);
          session.partial = '';
          session.lastFinal = event.utterance_id;
        } else if (event.type === 'partial') session.partial = text;
      });
      return id;
    },
    append(id, data) {
      const session = active;
      if (!session || session.id !== id) throw new LiveSpeechExpired();
      const pcm = Buffer.from(data, 'base64');
      if (
        pcm.length === 0 ||
        pcm.length > MAX_CHUNK_BYTES ||
        pcm.length % 2 !== 0 ||
        pcm.toString('base64') !== data ||
        session.bytes + pcm.length > MAX_RECORDING_BYTES
      )
        throw new SpeechAudioError();
      if (session.child.stdin.writableLength + pcm.length > MAX_CHUNK_BYTES)
        throw new SpeechBusyError();
      session.bytes += pcm.length;
      session.child.stdin.write(pcm);
      renew(session);
      return [session.finished, session.partial].filter(Boolean).join(' ').slice(0, MAX_TEXT);
    },
    stop,
  };
}
