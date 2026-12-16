import { afterEach, expect, it, vi } from 'vitest';
import { createGpuSwitch } from '../../src/engine/switcher.js';

afterEach(() => vi.useRealTimers());
function fixture(metricsPrefix = 'vllm:') {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-15T11:00:00+01:00'));
  const commands: string[][] = [],
    state = {
      image: false,
      legacy: false,
      textRequests: 0,
      imageRequests: 0,
      freeGpu: 32 * 1024 ** 3,
      now: 0,
    };
  const engines = createGpuSwitch('http://127.0.0.1:1', 'http://127.0.0.1:2', {
    run: async (args) => {
      commands.push(args);
      if (args[0] === 'show') return state.legacy ? 'active' : 'inactive';
      if (args[1] === 'xe-imagen.service') state.image = args[0] === 'start';
      return '';
    },
    now: () => state.now,
    wait: async () => {
      state.now += 31000;
    },
    fetch: async (url) => {
      const target = new URL(String(url));
      if (target.pathname === '/metrics')
        return new Response(
          `${metricsPrefix}num_requests_running{model="fixture"} ${state.textRequests}\n${metricsPrefix}num_requests_waiting{model="fixture"} 0\n`
        );
      if (target.port === '1' && target.pathname === '/health') return new Response('ok');
      if (!state.image) throw new Error('Image engine offline.');
      if (target.pathname === '/v1/unload') state.freeGpu = 32 * 1024 ** 3;
      return Response.json({
        status: 'ok',
        busy: state.imageRequests > 0,
        pending: 0,
        loading: '',
        resident_bytes: 32 * 1024 ** 3 - state.freeGpu,
        sleeping: false,
      });
    },
  });
  return { engines, state, commands };
}
it('uses only the fixed user services, starts images after stopping text, and restores text after image shutdown', async () => {
  const f = fixture();
  await f.engines.image();
  await f.engines.text();
  expect(f.commands.filter((c) => c[0] !== 'show')).toEqual([
    ['stop', 'b70-qwen38-vllm.service'],
    ['start', 'xe-imagen.service'],

    ['start', 'b70-qwen38-vllm.service'],
  ]);
});
it('refuses a second independent image-engine owner before changing either service', async () => {
  const f = fixture();
  f.state.legacy = true;
  await expect(f.engines.image()).rejects.toThrow('exclusive image-engine ownership');
  expect(f.commands.every((c) => c[0] === 'show')).toBe(true);
});
it.each(['vllm:', 'xe_serve:', 'xe_serve_'])(
  'uses %s engine counters to protect direct text requests',
  async (metricsPrefix) => {
    const f = fixture(metricsPrefix);
    f.state.textRequests = 1;
    await expect(f.engines.image()).rejects.toThrow('running or untracked');
    expect(f.commands.every((c) => c[0] === 'show')).toBe(true);
    f.state.textRequests = 0;
    await f.engines.image();
    expect(f.state.image).toBe(true);
  }
);
it('refuses to stop a busy image engine during restoration', async () => {
  const f = fixture();
  f.state.image = true;
  f.state.imageRequests = 1;
  await expect(f.engines.text()).rejects.toThrow('still has work');
  expect(f.commands.filter((c) => c[0] !== 'show')).toEqual([]);
});
it('releases the isolated image worker and keeps the gallery available before text starts', async () => {
  const f = fixture();
  f.state.freeGpu = 3 * 1024 ** 3;
  await f.engines.image();
  await f.engines.text();
  expect(f.state.image).toBe(true);
  expect(f.state.freeGpu).toBe(32 * 1024 ** 3);
});

it('rolls back a text recipe if the new service exposes the wrong model', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-23T10:00:00Z'));
  const actions: string[][] = [];
  const commit = vi.fn();
  const engines = createGpuSwitch('http://text', 'http://image', {
    run: async (args) => {
      if (args[0] === 'show') {
        if (args.includes('--property=LoadState')) return 'loaded';
        return args[1] === 'b70-qwen38-vllm.service' ? 'active' : 'inactive';
      }
      actions.push(args);
      return '';
    },
    fetch: async (url) =>
      new URL(String(url)).pathname === '/metrics'
        ? new Response('vllm:num_requests_running 0\nvllm:num_requests_waiting 0\n')
        : Response.json({ data: [{ id: 'Qwen3.8-27B' }] }),
  });
  await expect(engines.selectText('Qwen3.8-27B', 'inkling2-mini-exl3-b70', commit)).rejects.toThrow(
    'different model'
  );
  expect(commit).not.toHaveBeenCalled();
  expect(actions).toEqual([
    ['stop', 'b70-qwen38-vllm.service'],
    ['start', 'b70-inkling2-vllm.service'],
    ['stop', 'b70-inkling2-vllm.service'],
    ['start', 'b70-qwen38-vllm.service'],
  ]);
});

function xeFixture() {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-15T11:00:00+01:00'));
  const commands: string[] = [];
  const state = { resident: 'loaded', starting: false, imageBytes: 0, busy: false, legacy: false };
  const engines = createGpuSwitch(
    'http://127.0.0.1:8081',
    'http://127.0.0.1:8147',
    {
      wait: async () => {},
      residencyKey: async () => 'test',
      run: async (args) => {
        if (args[0] === 'show')
          return args[1] === 'b70-qwen4-xe-serve.service' ? 'active' : 'inactive';
        commands.push(args.join(' '));
        return '';
      },
      fetch: async (url, options) => {
        const { port, pathname } = new URL(String(url));
        if (port === '8147') {
          if (pathname === '/v1/unload') {
            commands.push('release image');
            state.imageBytes = 0;
          }
          return Response.json({
            status: 'ok',
            busy: false,
            pending: 0,
            loading: '',
            resident_bytes: state.imageBytes,
            sleeping: false,
          });
        }
        if (pathname === '/metrics')
          return new Response('xe_serve_num_requests_running 0\nxe_serve_num_requests_waiting 0\n');
        if (pathname === '/health') return new Response('ok');
        if (state.starting) {
          state.starting = false;
          throw new TypeError('fetch failed');
        }
        if (state.legacy) return new Response('', { status: 404 });
        if (pathname !== '/v1/residency') {
          expect(options?.method).toBe('POST');
          expect(options?.headers).toEqual({ 'x-b70-residency': 'test' });
          commands.push(pathname);
          if (state.busy) return new Response('', { status: 409 });
          state.resident = pathname === '/v1/load' ? 'loaded' : 'sleeping';
        }
        return Response.json({ state: state.resident, model: 'Qwen4-35B-A3B-XeBit4' });
      },
    },
    () => 'b70-qwen4-xe-serve.service'
  );
  return { state, commands, engines };
}
it('keeps xe-serve running across successive images and reloads only after image release', async () => {
  const { engines, state, commands } = xeFixture();
  await engines.image();
  state.imageBytes = 100;
  await engines.image();
  await engines.text();
  await engines.text();
  expect(commands).toEqual(['/v1/unload', 'release image', '/v1/load']);
});
it('does not stop xe-serve if a direct client races the unload', async () => {
  const { engines, state, commands } = xeFixture();
  state.busy = true;
  await expect(engines.image()).rejects.toThrow('active requests');
  expect(commands).toEqual(['/v1/unload']);
});
it('retains the service fallback for an older xe-serve', async () => {
  const { engines, state, commands } = xeFixture();
  state.legacy = true;
  await engines.image();
  await engines.text();
  expect(commands).toEqual(['stop b70-qwen4-xe-serve.service', 'start b70-qwen4-xe-serve.service']);
});

it('waits for the xe-serve listener on a cold Observatory boot', async () => {
  const { engines, state, commands } = xeFixture();
  state.starting = true;
  await engines.text();
  expect(state.starting).toBe(false);
  expect(commands).toEqual([]);
});

it('permits a late image swap and restores text after image admission closes', async () => {
  const { engines, commands } = xeFixture();
  vi.setSystemTime(new Date('2026-12-16T22:54:59+01:00'));
  await engines.image();
  vi.setSystemTime(new Date('2026-12-16T22:55:30+01:00'));
  await engines.text();
  await expect(engines.image()).rejects.toThrow('22:55');
  expect(commands).toEqual(['/v1/unload', '/v1/load']);
});
