import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { QWEN4_XE_SERVE } from '@observatory/contracts';
import { z } from 'zod';
import { TextEngineUnchanged } from './gpu-scheduler.js';

const snapshot = z.object({
  model: z.literal(QWEN4_XE_SERVE),
  state: z.enum(['loaded', 'sleeping']),
});

export class XeStarting extends Error {}

async function controllerKey() {
  const value = await readFile(join(homedir(), '.config/b70-observatory/xe-residency.env'), 'utf8');
  const key = /^B70_RESIDENCY_KEY=([a-f0-9]{64})$/.exec(value.trim())?.[1];
  if (!key) throw new Error('Invalid xe-serve controller key.');
  return key;
}

export function xeResidency(origin: string, fetcher: typeof fetch, readKey = controllerKey) {
  async function request(action: 'residency' | 'load' | 'unload') {
    const probe = action === 'residency';
    const target = new URL('/v1/' + action, origin);
    if (target.origin !== 'http://127.0.0.1:8081')
      throw new Error('Expected local xe-serve endpoint.');
    const response = await fetcher(target, {
      redirect: 'error',
      signal: AbortSignal.timeout(probe ? 3000 : 120000),
      ...(probe ? {} : { method: 'POST', headers: { 'x-b70-residency': await readKey() } }),
    }).catch((error: unknown) => {
      if (probe && error instanceof TypeError) throw new XeStarting('Waiting for xe-serve.');
      throw error;
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (probe && response.status === 503) throw new XeStarting('xe-serve is changing state.');
      if (probe && response.status === 404) return undefined;
      if (action === 'unload' && response.status === 409)
        throw new TextEngineUnchanged('xe-serve has active requests.');
      throw new Error('xe-serve ' + action + ' failed (' + response.status + ').');
    }
    const { state } = snapshot.parse(await response.json());
    if ((action === 'load' && state !== 'loaded') || (action === 'unload' && state !== 'sleeping'))
      throw new Error('xe-serve did not confirm ' + action + '.');
    return state;
  }
  return request;
}
