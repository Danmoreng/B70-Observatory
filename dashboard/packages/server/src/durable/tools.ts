import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createCodingTools } from '@earendil-works/pi-durable/tools';
import { defineExtension, defineTool, type ToolRegistration } from '@earendil-works/pi-durable';
import { obj, str, type Schema } from '@earendil-works/pi-schema';
import { getOrThrow, type ExecutionEnv } from '@earendil-works/pi-durable/env';
import { registerBrowserTools, registerDesktopTools } from '@observatory/runner';

export function createDashboardTools(browser: boolean, desktop = false, chat = false) {
  const coding = createCodingTools();
  const tools: ToolRegistration[] = [...(coding.tools ?? [])];
  // Reading is replay-safe; writes and shell commands are deliberately not.
  for (const tool of tools) if (tool.name === 'read') Object.assign(tool, { replay: 'safe' });
  if (chat)
    return defineExtension({
      name: 'b70-chat-read',
      tools: tools.filter((tool) => tool.name === 'read'),
    });
  tools.push(
    defineTool({
      name: 'ask_user',
      description: 'Ask a necessary follow-up question and wait for the user to answer.',
      parameters: obj({ question: str({ minLength: 1, maxLength: 16384 }) }),
      executionMode: 'sequential',
      async execute(args, api, context) {
        if (!api.env) throw new Error('Sandbox unavailable');
        getOrThrow(
          await api.env.writeFile(
            '/workspace/.b70-question.json',
            JSON.stringify({ version: 1, question: args.question }),
            context
          )
        );
        return { output: [{ type: 'text', text: args.question }], control: { terminate: true } };
      },
    })
  );
  for (const register of [
    ...(browser ? [registerBrowserTools] : []),
    ...(desktop ? [registerDesktopTools] : []),
  ])
    register(
      {
        registerTool(raw) {
          const schema = JSON.parse(
            JSON.stringify(raw.parameters, (key, value: unknown) =>
              key === '~kind' ? undefined : value
            )
          ) as Schema;
          tools.push(
            defineTool({
              name: String(raw.name),
              description: String(raw.description),
              parameters: schema,
              executionMode: 'sequential',
              async execute(args, api, context) {
                return await sandboxToolCall(api.env, args, String(raw.name), context);
              },
            })
          );
        },
        on() {
          return undefined;
        },
      },
      true
    );
  return defineExtension({
    name: 'b70-coding',
    tools,
    sections: [
      {
        key: 'b70-tools',
        render: () =>
          'You are working in /workspace in an isolated development environment. Use read, edit, write, and bash. You can view images returned by read and the browser and desktop tools. ' +
          'For generate_image, only prompt is required. Set directory to the destination folder if the app expects images there. Use the returned webPath directly in the app. You can view the image again later with read and previewPath. For additional image editing, magick and ffmpeg are available through bash. ' +
          (desktop
            ? 'For native GUI testing, build the app with bash, start it using desktop_start and desktop_launch, and verify it using desktop_observe and desktop_action. For inputs, use the snapshot ID and pixel coordinates from the latest desktop image. A new runtime starts with a new desktop, while source code persists in the workspace. '
            : '') +
          'Complete a task only after running the appropriate checks. Use ask_user for necessary follow-up questions. User interruptions steer the current task. Do not make external network connections. Use only the tools provided.',
      },
    ],
  });
}
export async function sandboxToolCall(
  env: ExecutionEnv | undefined,
  args: unknown,
  name: string,
  context: typeof BACKGROUND_CONTEXT,
  timeout = 120
) {
  if (!env) throw new Error('Sandbox unavailable');
  let output = '';
  const result = getOrThrow(
    await env.exec(
      [
        '/usr/bin/node',
        '/runtime/durable-browser-client.js',
        Buffer.from(JSON.stringify({ name, args })).toString('base64url'),
      ],
      {
        timeout,
        onOutput: (text) => {
          if (output.length + text.length > 4 * 1024 * 1024)
            throw new Error('Sandbox tool result too large');
          output += text;
        },
      },
      context
    )
  );
  if (result.exitCode !== 0) throw new Error('Sandbox tool worker failed');
  const parsed = JSON.parse(output) as {
    content?: Array<
      { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }
    >;
    isError?: boolean;
  };
  return {
    output: parsed.content ?? [{ type: 'text' as const, text: 'No sandbox tool result.' }],
    isError: parsed.isError,
  };
}
