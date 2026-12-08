import type { FastifyInstance } from 'fastify';
import {
  SpeechInputSchema,
  SpeechLiveChunkSchema,
  SpeechLiveSessionSchema,
  SpeechLiveStartSchema,
} from '@observatory/contracts';
import { SpeechAudioError, SpeechBusyError, type SpeechTranscriber } from './service.js';
import { LiveSpeechExpired, type LiveSpeech } from './live.js';

export function registerSpeechRoutes(
  app: FastifyInstance,
  speech?: SpeechTranscriber,
  live?: LiveSpeech
): void {
  app.get('/api/speech/status', async (_request, reply) => {
    reply.header('cache-control', 'no-store');
    const available = speech?.available() ?? false;
    return {
      available,
      device: 'cpu',
      maxSeconds: 120,
      ...(available && live?.available() ? { live: true } : {}),
    };
  });
  app.post('/api/speech/transcribe', { bodyLimit: 12 * 1024 * 1024 }, async (request, reply) => {
    reply.header('cache-control', 'no-store');
    if (!speech?.available())
      return reply.code(503).send({
        error: {
          code: 'service_unavailable',
          message: 'Local speech recognition is unavailable.',
        },
      });
    const parsed = SpeechInputSchema.safeParse(request.body);
    if (!parsed.success)
      return reply
        .code(400)
        .send({ error: { code: 'bad_request', message: 'Invalid audio recording.' } });
    const abort = new AbortController();
    const disconnected = () => abort.abort();
    request.raw.once('aborted', disconnected);
    reply.raw.once('close', disconnected);
    try {
      return { text: await speech.transcribe(parsed.data, abort.signal) };
    } catch (error) {
      const status =
        error instanceof SpeechBusyError ? 429 : error instanceof SpeechAudioError ? 400 : 503;
      return reply.code(status).send({
        error: {
          code:
            status === 429
              ? 'too_many_requests'
              : status === 400
                ? 'bad_request'
                : 'service_unavailable',
          message:
            status === 429
              ? 'Speech recognition is busy. Try again shortly.'
              : status === 400
                ? 'Recording must contain at most two minutes of audio.'
                : 'Transcription failed. Your typed text is unchanged.',
        },
      });
    } finally {
      request.raw.removeListener('aborted', disconnected);
      reply.raw.removeListener('close', disconnected);
    }
  });
  if (live) {
    app.post('/api/speech/live', { bodyLimit: 256 }, async (request, reply) => {
      reply.header('cache-control', 'no-store');
      const input = SpeechLiveStartSchema.safeParse(request.body);
      if (!input.success) return reply.code(400).send();
      if (!speech?.available() || !live.available()) return reply.code(503).send();
      try {
        return { id: live.start(input.data.language) };
      } catch (error) {
        return reply.code(error instanceof SpeechBusyError ? 429 : 503).send();
      }
    });
    app.post('/api/speech/live/:id', { bodyLimit: 86_000 }, async (request, reply) => {
      reply.header('cache-control', 'no-store');
      const params = SpeechLiveSessionSchema.safeParse(request.params);
      const input = SpeechLiveChunkSchema.safeParse(request.body);
      if (!params.success || !input.success) return reply.code(400).send();
      try {
        return { text: live.append(params.data.id, input.data.data) };
      } catch (error) {
        if (error instanceof LiveSpeechExpired) return reply.code(404).send();
        if (error instanceof SpeechBusyError) return reply.code(429).send();
        return reply.code(error instanceof SpeechAudioError ? 400 : 503).send();
      }
    });
    app.delete('/api/speech/live/:id', async (request, reply) => {
      const params = SpeechLiveSessionSchema.safeParse(request.params);
      if (!params.success) return reply.code(400).send();
      live.stop(params.data.id);
      return reply.code(204).send();
    });
  }
  app.addHook('onClose', async () => {
    live?.stop();
    speech?.close();
  });
}
