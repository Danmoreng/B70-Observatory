import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { berlinMinutes } from '../durable/working-hours.js';
import { TextEngineUnchanged } from './gpu-scheduler.js';
import { QWEN4_XE_SERVE, type TextRecipe } from '@observatory/contracts';
import { xeResidency, XeStarting } from './xe-residency.js';
import { z } from 'zod';

const snapshot = z.object({
  status: z.literal('ok'),
  busy: z.boolean(),
  pending: z.number().int().nonnegative(),
  loading: z.string(),
  resident_bytes: z.number().nonnegative(),
  sleeping: z.boolean(),
});
const exec = promisify(execFile);
export const textUnits: Record<TextRecipe, string> = {
  'Qwen4-35B-A3B': 'b70-qwen4-vllm.service',
  [QWEN4_XE_SERVE]: 'b70-qwen4-xe-serve.service',
  'Qwen3.8-27B': 'b70-qwen38-vllm.service',
  'inkling2-mini-exl3-b70': 'b70-inkling2-vllm.service',
};
const TEXT = 'b70-qwen38-vllm.service',
  IMAGE = 'xe-imagen.service';
interface SwitchIO {
  run: (args: string[]) => Promise<string>;
  fetch: typeof fetch;
  residencyKey: () => Promise<string>;
  wait: (ms: number) => Promise<unknown>;
  now: () => number;
}
export function createGpuSwitch(
  textOrigin: string,
  imageOrigin: string,
  io: Partial<SwitchIO> = {},
  selectedUnit: () => string = () => TEXT
) {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error('GPU switching requires a POSIX user service manager.');
  const run =
    io.run ??
    (async (args: string[]) => {
      const result = await exec('/usr/bin/systemctl', ['--user', ...args], {
        timeout: 90000,
        maxBuffer: 16384,
        env: {
          ...process.env,
          XDG_RUNTIME_DIR: `/run/user/${uid}`,
          DBUS_SESSION_BUS_ADDRESS: `unix:path=/run/user/${uid}/bus`,
        },
      });
      return result.stdout;
    });
  const command = async (action: 'start' | 'stop', unit: string) => {
    await run([action, unit]);
  };
  const fetcher = io.fetch ?? fetch,
    wait = io.wait ?? delay,
    now = io.now ?? Date.now;
  const control = xeResidency(textOrigin, fetcher, io.residencyKey);
  const textState = async () => {
    if (selectedUnit() !== textUnits[QWEN4_XE_SERVE]) return undefined;
    // Type=simple reports active before the HTTP listener binds on cold boot.
    const deadline = now() + 120000;
    while (now() < deadline && berlinMinutes() < 22 * 60 + 55) {
      const state = (
        await run(['show', selectedUnit(), '--property=ActiveState', '--value'])
      ).trim();
      if (state === 'inactive' || state === 'failed') return undefined;
      if (state === 'active') {
        try {
          return await control('residency');
        } catch (error) {
          if (!(error instanceof XeStarting)) throw error;
        }
      } else if (state !== 'activating') throw new Error('xe-serve is changing state.');
      await wait(1000);
    }
    throw new Error('xe-serve residency probe timed out.');
  };
  const get = async (origin: string, route: string) => {
    const response = await fetcher(new URL(route, origin), {
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Engine not ready.');
    }
    return response;
  };
  const ready = async (origin: string, route: string, seconds: number) => {
    const deadline = now() + seconds * 1000;
    while (now() < deadline && berlinMinutes() < 22 * 60 + 55) {
      try {
        const response = await get(origin, route);
        await response.body?.cancel();
        return;
      } catch {
        await wait(1000);
      }
    }
    throw new Error('Engine readiness deadline exceeded.');
  };
  // The HTTP server stays up for the gallery. Only the isolated XE worker
  // holds GPU memory. Require an acknowledged release before loading text.
  const health = async () => snapshot.parse(await (await get(imageOrigin, '/health')).json());
  const releaseImage = async () => {
    const until = now() + 120000;
    while (true) {
      const state = await health();
      if (!state.busy && !state.pending && !state.loading) {
        if (!state.resident_bytes) return;
        const response = await fetcher(new URL('/v1/unload', imageOrigin), {
          method: 'POST',
          redirect: 'error',
          headers: { 'content-type': 'application/json' },
          body: '{}',
          signal: AbortSignal.timeout(60000),
        });
        await response.body?.cancel();
        if (!response.ok) throw new Error('XE Imagen refused GPU release.');
      }
      if (now() >= until) throw new Error('Image engine still has work. Text restoration blocked.');
      await wait(350);
    }
  };
  const ensureImage = async () => {
    const state = await health().catch(() => undefined);
    if (state) return state;
    await command('start', IMAGE);
    await ready(imageOrigin, '/health', 100);
    return health();
  };
  const assertOwnership = async () => {
    const oldEngine = await run([
      'show',
      'diffusion-desk-comfyui.service',
      '--property=ActiveState',
      '--value',
    ]);
    if (['active', 'activating'].includes(oldEngine.trim()))
      throw new TextEngineUnchanged(
        'ComfyUI is active. Transfer exclusive image-engine ownership before switching.'
      );
    const legacy = await run([
      'show',
      'diffusion-desk-web.service',
      '--property=ActiveState',
      '--value',
    ]);
    if (['active', 'activating'].includes(legacy.trim()))
      throw new TextEngineUnchanged(
        'Standalone Diffusion Desk generation is active. An operator must transfer exclusive image-engine ownership to this gateway before enabling agent image tools.'
      );
  };
  const assertTextIdle = async (required = false) => {
    try {
      const until = now() + 30000;
      while (true) {
        const metrics = await (await get(textOrigin, '/metrics')).text();
        const counters = [
          ...metrics.matchAll(
            /^(?:vllm:|xe_serve[:_])num_requests_(running|waiting)(?:\{[^\n]*\})?\s+([\d.eE+-]+)/gm
          ),
        ];
        const names = new Set(counters.map((m) => m[1]));
        if (
          names.has('running') &&
          names.has('waiting') &&
          counters.every((m) => Number(m[2]) === 0)
        )
          break;
        if (now() >= until) throw new Error('Text engine still has running or untracked requests.');
        await wait(500);
      }
    } catch (error) {
      if (required) throw error;
      const health = await get(textOrigin, '/health').catch(() => undefined);
      if (health) {
        await health.body?.cancel();
        throw error;
      }
    }
  };
  const checkModel = async (model: TextRecipe) => {
    await ready(textOrigin, '/health', 660);
    const list = (await (await get(textOrigin, '/v1/models')).json()) as {
      data?: Array<{ id: string }>;
    };
    if (!list.data?.some((entry) => entry.id === model))
      throw new Error('Loaded engine returned a different model ID.');
  };
  const restoreText = async (previous: TextRecipe, next: TextRecipe, wasActive: boolean) => {
    await command('stop', textUnits[next]);
    if (wasActive && berlinMinutes() < 22 * 60 + 45) {
      await command('start', textUnits[previous]);
      await checkModel(previous);
    }
  };
  return {
    assertOwnership,
    restoreText,
    async selectText(
      previous: TextRecipe,
      next: TextRecipe,
      commit: () => void,
      journal?: {
        begin(wasActive: boolean): void;
        rollback(): void;
      }
    ) {
      if (berlinMinutes() >= 22 * 60 + 45) throw new Error('Daily shutdown: no new model load.');
      await assertOwnership();
      const unitState = async (unit: string) =>
        (await run(['show', unit, '--property=ActiveState', '--value'])).trim();
      const imageState = await unitState(IMAGE);
      if (imageState === 'active') await releaseImage();
      else if (imageState !== 'inactive' && imageState !== 'failed')
        throw new Error('Finish image work and return to text mode before switching models.');
      const oldUnit = textUnits[previous],
        nextUnit = textUnits[next];
      if ((await run(['show', nextUnit, '--property=LoadState', '--value'])).trim() !== 'loaded')
        throw new Error('Selected text service is not installed.');
      const previousState = await unitState(oldUnit);
      if (!['active', 'inactive', 'failed'].includes(previousState))
        throw new Error('Previous text service is changing state.');
      const wasActive = previousState === 'active';
      if (wasActive) {
        await checkModel(previous);
        await assertTextIdle(true);
      } else {
        const endpoint = await fetcher(new URL('/health', textOrigin), {
          signal: AbortSignal.timeout(3000),
        }).catch(() => undefined);
        if (endpoint) {
          await endpoint.body?.cancel();
          throw new Error('Another service owns the text endpoint.');
        }
      }
      journal?.begin(wasActive);
      try {
        await command('stop', oldUnit);
        await command('start', nextUnit);
        await checkModel(next);
        commit();
      } catch (error) {
        await restoreText(previous, next, wasActive);
        journal?.rollback();
        throw error;
      }
    },
    async image() {
      let textStopRequested = false;
      try {
        if (berlinMinutes() >= 22 * 60 + 45)
          throw new Error('Daily shutdown: no new image-engine start after 22:45.');
        await assertOwnership();
        // The gateway has drained all of its streams. Also verify the engine's
        // own counters before stopping it; direct/bypassing callers block swap.
        const current = await textState();
        if (current !== 'sleeping') {
          await assertTextIdle(current === 'loaded');
          textStopRequested = true;
          if (current === 'loaded') await control('unload');
          else await command('stop', selectedUnit());
        }
        await ensureImage();
      } catch (error) {
        if (!textStopRequested)
          throw new TextEngineUnchanged(
            error instanceof Error ? error.message : 'GPU switch preflight failed.'
          );
        throw error;
      }
    },
    async text() {
      await assertOwnership();
      await ensureImage();
      await releaseImage();
      if (berlinMinutes() >= 22 * 60 + 55)
        throw new Error('Daily shutdown: text engine was not restarted.');
      const current = await textState();
      if (current === 'sleeping') await control('load');
      else if (!current) await command('start', selectedUnit());
      await ready(textOrigin, '/health', 660);
    },
  };
}
