import { describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { buildApp } from '../src/app.js';
import { loadServerConfig } from '../src/config.js';
import { SpeechBusyError, type SpeechTranscriber } from '../src/speech/service.js';
import type { LiveSpeech } from '../src/speech/live.js';

const input = { data: 'UklGRg==', mimeType: 'audio/mp4', language: 'de-DE' };
function setup(speech?: SpeechTranscriber, lan = false, liveSpeech?: LiveSpeech) {
  return buildApp({
    version: 'test',
    loggerLevel: 'silent',
    config: loadServerConfig(),
    speech,
    liveSpeech,
    ...(lan
      ? {
          auth: {
            mode: 'lan' as const,
            browserAuthMode: 'none' as const,
            gatewayAuthMode: 'none' as const,
            sessions: {} as never,
            sessionDays: 1,
            cookieSecure: false,
          },
        }
      : {}),
  });
}
function recognizer(): SpeechTranscriber {
  return { available: () => true, transcribe: vi.fn(async () => 'Ein Test.'), close: vi.fn() };
}

describe('local CPU dictation', () => {
  it('reports disabled speech without affecting the dashboard', async () => {
    const app = setup();
    expect((await app.inject('/api/speech/status')).json()).toEqual({
      available: false,
      device: 'cpu',
      maxSeconds: 120,
    });
    expect(
      (await app.inject({ method: 'POST', url: '/api/speech/transcribe', payload: input }))
        .statusCode
    ).toBe(503);
    await app.close();
  });
  it('validates the recording and returns only recognized text', async () => {
    const speech = recognizer();
    const app = setup(speech);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/speech/transcribe',
          payload: { ...input, model: '/tmp/arbitrary' },
        })
      ).statusCode
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/speech/transcribe',
          payload: { ...input, mimeType: 'text/html' },
        })
      ).statusCode
    ).toBe(400);
    expect(speech.transcribe).not.toHaveBeenCalled();
    const response = await app.inject({
      method: 'POST',
      url: '/api/speech/transcribe',
      payload: input,
    });
    expect(response.json()).toEqual({ text: 'Ein Test.' });
    expect(speech.transcribe).toHaveBeenCalledWith(input, expect.any(AbortSignal));
    expect(response.headers['permissions-policy']).toContain('microphone=(self)');
    await app.close();
    expect(speech.close).toHaveBeenCalled();
  });
  it('keeps same-origin protection for audio uploads', async () => {
    const speech = recognizer();
    const app = setup(speech, true);
    const response = await app.inject({
      method: 'POST',
      url: '/api/speech/transcribe',
      headers: { origin: 'https://unrelated.example' },
      payload: input,
    });
    expect(response.statusCode).toBe(403);
    expect(speech.transcribe).not.toHaveBeenCalled();
    await app.close();
  });
  it('bounds concurrency and sanitizes native process failures', async () => {
    const speech = recognizer();
    const app = setup(speech);
    vi.mocked(speech.transcribe).mockRejectedValueOnce(new SpeechBusyError());
    expect(
      (await app.inject({ method: 'POST', url: '/api/speech/transcribe', payload: input }))
        .statusCode
    ).toBe(429);
    vi.mocked(speech.transcribe).mockRejectedValueOnce(
      new Error('private recording text and host path')
    );
    const response = await app.inject({
      method: 'POST',
      url: '/api/speech/transcribe',
      payload: input,
    });
    expect(response.statusCode).toBe(503);
    expect(response.body).not.toContain('private recording');
    await app.close();
  });
  it('requires an absolute executable and model together', () => {
    expect(() =>
      loadServerConfig({ OBSERVATORY_SPEECH_EXECUTABLE: '/usr/bin/nemo-speech' })
    ).toThrow();
    expect(() =>
      loadServerConfig({
        OBSERVATORY_SPEECH_EXECUTABLE: 'relative',
        OBSERVATORY_SPEECH_MODEL: '/model.gguf',
      })
    ).toThrow();
  });
  it('enforces same-origin live PCM requests and keeps final transcription separate', async () => {
    const id = randomUUID();
    const live = {
      available: () => true,
      start: vi.fn(() => id),
      append: vi.fn(() => 'Vorschau'),
      stop: vi.fn(),
    };
    const speech = recognizer();
    const app = setup(speech, true, live);
    try {
      expect((await app.inject('/api/speech/status')).json()).toMatchObject({ live: true });
      const headers = { host: 'observatory.test', origin: 'http://observatory.test' };
      const start = {
        method: 'POST' as const,
        url: '/api/speech/live',
        headers,
        payload: { language: 'de-DE' },
      };
      expect(
        (await app.inject({ ...start, headers: { origin: 'https://unrelated.example' } }))
          .statusCode
      ).toBe(403);
      expect((await app.inject(start)).json()).toEqual({ id });
      const chunk = {
        method: 'POST' as const,
        url: `${start.url}/${id}`,
        headers,
        payload: { data: 'AAAAAA==' },
      };
      expect((await app.inject({ ...chunk, payload: { data: '*' } })).statusCode).toBe(400);
      expect((await app.inject(chunk)).json()).toEqual({ text: 'Vorschau' });
      expect(live.append).toHaveBeenCalledExactlyOnceWith(id, chunk.payload.data);
      expect(speech.transcribe).not.toHaveBeenCalled();
      expect((await app.inject({ method: 'DELETE', url: chunk.url, headers })).statusCode).toBe(
        204
      );
      expect(live.stop).toHaveBeenCalledWith(id);
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/speech/transcribe',
            payload: input,
            headers,
          })
        ).json()
      ).toEqual({ text: 'Ein Test.' });
    } finally {
      await app.close();
    }
  });
});
