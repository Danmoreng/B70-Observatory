/**
 * Immutable cockpit extension mounted by the trusted launcher (only when the
 * operator configured a browser runtime root). Registers the bounded browser
 * tools for the own sandboxed preview: open, inspect, act, screenshot.
 *
 * The extension never trusts the model for paths, hosts or URLs: navigation
 * is restricted to the isolated loopback, screenshots are validated against
 * the fixed byte/pixel policy, and an honest error is returned instead of a
 * fake success or a fake image.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import {
  BrowserError,
  BrowserInputError,
  BrowserNavigationError,
  BrowserSession,
  type BrowserAction,
  type BrowserEngine,
} from './browser.js';

type ExtensionApi = {
  registerTool(tool: Record<string, unknown>): void;
  on?(event: string, handler: (event: Record<string, unknown>) => void): unknown;
};

const BROWSER_ROOT = '/browser';

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof BrowserError) return error.message;
  if (error instanceof Error && error.message.length > 0) return error.message.slice(0, 300);
  return fallback;
}

function toolError(error: unknown, fallback: string) {
  const code = error instanceof BrowserError ? error.code : 'browser_runtime';
  return {
    isError: true,
    content: [
      { type: 'text', text: `Browser preview [${code}]: ${errorMessage(error, fallback)}` },
    ],
    details: { code },
  };
}

export default function browserExtension(
  pi: ExtensionApi,
  enabled = process.env.B70_BROWSER_ROOT === BROWSER_ROOT,
  createSession: (engine: BrowserEngine) => BrowserSession = (engine) => {
    if (engine === 'firefox')
      throw new BrowserInputError('Firefox requires the isolated desktop runtime.');
    return new BrowserSession();
  }
): void {
  if (!enabled) return;
  // After a runtime failure the broken session is closed and the next tool call
  // transparently starts a fresh one; only a real session shutdown performs
  // the final cleanup.
  let selected: BrowserEngine = 'chromium';
  const sessions = new Map<BrowserEngine, BrowserSession>();
  const session = (): BrowserSession => {
    let active = sessions.get(selected);
    if (active === undefined || !active.isRunning) {
      if (active) void active.close();
      active = createSession(selected);
      sessions.set(selected, active);
    }
    return active;
  };

  // Session shutdown (abort, quit, replacement) must not leave a browser
  // process inside the scope.
  pi.on?.('session_shutdown', async () => {
    await Promise.allSettled([...sessions.values()].map((current) => current.close()));
    sessions.clear();
  });

  const stopOnError = async <T>(operation: () => Promise<T>): Promise<T> => {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof BrowserInputError || error instanceof BrowserNavigationError)
        throw error;
      const current = sessions.get(selected);
      sessions.delete(selected);
      if (current !== undefined) await current.close().catch(() => undefined);
      throw error;
    }
  };

  // Return the same viewport image to the model and the human transcript.
  // A failed capture must not claim that an already completed click failed:
  // blindly retrying that click could submit a form twice.
  const withPreviewImage = async (
    text: string,
    details: Record<string, unknown> = {},
    signal?: AbortSignal
  ) => {
    try {
      const shot = await session().screenshot(false, signal);
      return {
        content: [
          ...(text ? [{ type: 'text', text }] : []),
          { type: 'image', mimeType: 'image/png', data: shot.png.toString('base64') },
        ],
        details: {
          ...details,
          screenshot: { width: shot.width, height: shot.height, byteLength: shot.byteLength },
        },
      };
    } catch (error) {
      const message = errorMessage(error, 'Capture failed.');
      return {
        content: [
          {
            type: 'text',
            text: `${text ? text + '\n' : ''}Operation completed. Automatic screenshot failed: ${message} Do not repeat the operation just because its screenshot failed.`,
          },
        ],
        details: { ...details, screenshotError: message },
      };
    }
  };

  pi.registerTool({
    name: 'browser_open',
    label: 'Open preview',
    description:
      'Opens your local preview on the visible test desktop when available. Chromium is the default; set browser=firefox to use Firefox. Other browser tools operate on the last selected instance. The preview supports HTTP only on 127.0.0.1, localhost, or [::1] and automatically returns a screenshot to the model and transcript. The default viewport is 1440×900. Use browser_resize to resize the page without reloading. The test desktop limits visible sizes. Start a preview server in the workspace first.',
    parameters: {
      '~kind': 'Object',
      type: 'object',
      properties: {
        browser: {
          type: 'string',
          enum: ['chromium', 'firefox'],
          description: 'Browser to use (default: Chromium).',
        },
        url: {
          '~kind': 'String',
          type: 'string',
          description: 'Local loopback preview URL, e.g. http://127.0.0.1:5173',
        },
        width: {
          '~kind': 'Number',
          type: 'integer',
          minimum: 320,
          maximum: 1920,
          description: 'Viewport width (default: 1440).',
        },
        height: {
          '~kind': 'Number',
          type: 'integer',
          minimum: 320,
          maximum: 8192,
          description: 'Viewport height (default: 900).',
        },
      },
      required: ['url'],
      additionalProperties: false,
    },
    executionMode: 'sequential',
    async execute(
      _toolCallId: string,
      params: { url: string; width?: number; height?: number; browser?: BrowserEngine },
      signal?: AbortSignal
    ) {
      try {
        if (params.browser !== undefined && !['chromium', 'firefox'].includes(params.browser))
          throw new BrowserInputError('Invalid browser.');
        selected = params.browser ?? 'chromium';
        const info = await stopOnError(() =>
          session().navigate(
            params.url,
            {
              width: params.width ?? 1440,
              height: params.height ?? 900,
            },
            signal
          )
        );
        return await withPreviewImage(
          JSON.stringify({ browser: selected, url: info.url, title: info.title }),
          { url: info.url },
          signal
        );
      } catch (error) {
        return toolError(error, 'Could not open the preview.');
      }
    },
  });

  pi.registerTool({
    name: 'browser_resize',
    label: 'Resize preview',
    description:
      'Resizes the last selected browser instance without reloading the page. Game state, forms, and JavaScript state are preserved. For wide web or 3D interfaces, try 1800×1000. The visible desktop supports up to 1880×1040, or less if a smaller desktop is already running. Returns the screenshot and its actual dimensions.',
    parameters: {
      '~kind': 'Object',
      type: 'object',
      properties: {
        width: { '~kind': 'Number', type: 'integer', minimum: 320, maximum: 1920 },
        height: { '~kind': 'Number', type: 'integer', minimum: 320, maximum: 8192 },
      },
      required: ['width', 'height'],
      additionalProperties: false,
    },
    executionMode: 'sequential',
    async execute(_id: string, params: { width: number; height: number }, signal?: AbortSignal) {
      try {
        const size = await stopOnError(() => session().resize(params, signal));
        return await withPreviewImage('', { viewport: size }, signal);
      } catch (error) {
        return toolError(error, 'Could not resize the preview.');
      }
    },
  });

  pi.registerTool({
    name: 'browser_inspect',
    label: 'Inspect preview',
    description:
      'Shows controls, page text, and a screenshot of the current preview. Pass a control ref directly to browser_action. References remain valid until the next inspection or navigation.',
    parameters: {
      '~kind': 'Object',
      type: 'object',
      properties: {
        selector: {
          '~kind': 'String',
          type: 'string',
          description: 'Optional native CSS selector for a specific element.',
        },
      },
      additionalProperties: false,
    },
    executionMode: 'sequential',
    async execute(_toolCallId: string, params: { selector?: string }, signal?: AbortSignal) {
      try {
        const report = await stopOnError(() => session().inspect(params.selector, signal));
        return await withPreviewImage(report, {}, signal);
      } catch (error) {
        return toolError(error, 'Could not inspect the preview.');
      }
    },
  });

  pi.registerTool({
    name: 'browser_action',
    label: 'Interact with preview',
    description:
      'Performs an action and returns a screenshot. For click, type, or scrolling to an element, use a ref from browser_inspect or a native CSS selector. The type action can also use the focused input field. The press action presses one key. Scrolling without a target uses delta in pixels. The reload action reloads the page.',
    parameters: {
      '~kind': 'Object',
      type: 'object',
      properties: {
        action: {
          '~kind': 'String',
          type: 'string',
          enum: ['click', 'type', 'press', 'scroll', 'reload'],
        },
        selector: {
          '~kind': 'String',
          type: 'string',
          description: 'Native CSS selector as an alternative to ref, e.g. a[href="#/projects"].',
        },
        ref: {
          type: 'string',
          maxLength: 32,
          description: 'Element reference from the latest browser_inspect output.',
        },
        text: {
          '~kind': 'String',
          type: 'string',
          description: 'Text for type (maximum 4096 characters).',
        },
        key: {
          '~kind': 'String',
          type: 'string',
          minLength: 1,
          maxLength: 16,
          description: 'Single key for press, e.g. W, 0, KeyZ, Digit0, Space, Enter, or ArrowUp.',
        },
        delta: {
          '~kind': 'Number',
          type: 'integer',
          minimum: -20000,
          maximum: 20000,
          description: 'Scroll delta in pixels (default: 800).',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    executionMode: 'sequential',
    async execute(
      _toolCallId: string,
      params: Omit<BrowserAction, 'kind'> & { action: BrowserAction['kind'] },
      signal?: AbortSignal
    ) {
      try {
        const { action, ...args } = params;
        await stopOnError(() => session().act({ kind: action, ...args }, signal));
        return await withPreviewImage('', { action }, signal);
      } catch (error) {
        return toolError(error, 'Could not perform the action.');
      }
    },
  });

  pi.registerTool({
    name: 'browser_screenshot',
    label: 'Capture screenshot',
    description:
      'Captures a bounded PNG screenshot of the current preview. Captures the viewport by default; set fullPage for a capture up to 8192 px high. The limits are 2 MiB and 1920×8192. The image is returned to the model as image content and can be viewed in the tool event on the dashboard.',
    parameters: {
      '~kind': 'Object',
      type: 'object',
      properties: {
        label: {
          '~kind': 'String',
          type: 'string',
          description: 'Short image caption (maximum 128 characters).',
        },
        fullPage: {
          '~kind': 'Boolean',
          type: 'boolean',
          description: 'Capture the full page within the size limits.',
        },
      },
      additionalProperties: false,
    },
    executionMode: 'sequential',
    async execute(
      _toolCallId: string,
      params: { label?: string; fullPage?: boolean },
      signal?: AbortSignal
    ) {
      try {
        const shot = await stopOnError(() =>
          session().screenshot(params.fullPage === true, signal)
        );
        const label = (params.label ?? 'Preview').trim().slice(0, 128) || 'Preview';
        // Optional best-effort copy under the private per-run profile; never
        // a source change and never required for the model round trip.
        const sequence = String(Date.now()).slice(-6);
        const fileName = `${sequence}-${
          label
            .toLowerCase()
            .normalize('NFKD')
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, 40) || 'image'
        }.png`;
        try {
          await mkdir('/profile/screenshots', { recursive: true, mode: 0o700 });
          await writeFile(`/profile/screenshots/${fileName}`, shot.png, {
            flag: 'wx',
            mode: 0o600,
          });
        } catch {
          // A missing copy must not turn a successful screenshot into an error.
        }
        return {
          content: [
            ...(shot.clipped
              ? [{ type: 'text', text: 'Screenshot height limited to 8192 px.' }]
              : []),
            { type: 'image', mimeType: 'image/png', data: shot.png.toString('base64') },
          ],
          details: {
            width: shot.width,
            height: shot.height,
            byteLength: shot.byteLength,
            clipped: shot.clipped,
          },
        };
      } catch (error) {
        return toolError(error, 'Could not capture the screenshot. Check that a preview is open.');
      }
    },
  });
}
