import { SpeechLiveSessionSchema, SpeechResultSchema } from '@observatory/contracts';
import workletUrl from './dictation-worklet.js?url&no-inline';

const LIVE_URL = '/api/speech/live';
const MAX_PENDING_BYTES = 64_000;

export function prepareLiveDictation(onText: (text: string) => void) {
  if (typeof AudioContext === 'undefined' || typeof AudioWorkletNode === 'undefined') return;
  let context: AudioContext;
  try {
    context = new AudioContext();
  } catch {
    return;
  }
  if (!context.audioWorklet) {
    void context.close().catch(() => {});
    return;
  }
  const ready = Promise.all([context.resume(), context.audioWorklet.addModule(workletUrl)]).then(
    () => true,
    () => false
  );
  const abort = new AbortController();
  let endpoint: string | undefined;
  let closed = false;
  let pending = false;
  let packets: Uint8Array[] = [];
  let bytes = 0;
  let source: MediaStreamAudioSourceNode | undefined;
  let worklet: AudioWorkletNode | undefined;

  function stopSession(url: string) {
    void fetch(url, { method: 'DELETE', credentials: 'same-origin', keepalive: true }).catch(
      () => {}
    );
  }

  function close() {
    if (closed) return;
    closed = true;
    abort.abort();
    if (worklet) {
      worklet.port.onmessage = null;
      worklet.port.close();
      worklet.disconnect();
    }
    source?.disconnect();
    packets = [];
    void context.close().catch(() => {});
    if (endpoint) stopSession(endpoint);
  }

  async function send() {
    if (!endpoint || pending || closed || bytes === 0) return;
    const data = btoa(packets.map((packet) => String.fromCharCode(...packet)).join(''));
    packets = [];
    bytes = 0;
    pending = true;
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(3_000)]),
        body: JSON.stringify({ data }),
      });
      if (!response.ok) throw new Error('Live dictation unavailable');
      const { text } = SpeechResultSchema.parse(await response.json());
      if (!closed) onText(text);
    } catch {
      close();
    } finally {
      pending = false;
      if (!closed && bytes > 0) void send();
    }
  }

  return {
    async start(stream: MediaStream) {
      try {
        if (!(await ready) || closed) return close();
        const opening = fetch(LIVE_URL, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          signal: AbortSignal.timeout(3_000),
          body: JSON.stringify({ language: 'de-DE' }),
        })
          .then(async (response) => {
            if (!response.ok) throw new Error('Live dictation unavailable');
            const { id } = SpeechLiveSessionSchema.parse(await response.json());
            endpoint = `${LIVE_URL}/${id}`;
            if (closed) stopSession(endpoint);
            else void send();
          })
          .catch(close);
        source = context.createMediaStreamSource(stream);
        worklet = new AudioWorkletNode(context, 'observatory-dictation', {
          channelCount: 1,
          channelCountMode: 'explicit',
        });
        worklet.port.onmessage = ({ data }: MessageEvent<ArrayBuffer>) => {
          if (closed) return;
          if (bytes + data.byteLength > MAX_PENDING_BYTES) return close();
          packets.push(new Uint8Array(data));
          bytes += data.byteLength;
          void send();
        };
        worklet.onprocessorerror = close;
        // The worklet leaves its output quiet. Connecting it keeps capture active on Safari.
        source.connect(worklet).connect(context.destination);
        await opening;
      } catch {
        close();
      }
    },
    close,
  };
}
