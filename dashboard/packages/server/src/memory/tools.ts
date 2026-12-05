import type { AgentTaskStore } from '../runner/task-store.js';
import { memoryControl } from './controller.js';
import { memoryEvidence } from './evidence.js';
import { defineTool, type ToolRegistration } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';
import type { MemoryStore } from './store.js';
/** The project binding and read/write policy come from the trusted runner, never tool arguments. */
export function memoryTools(
  memory: MemoryStore,
  projectId: string,
  runId: string,
  tasks?: AgentTaskStore
): ToolRegistration[] {
  return [
    ...(tasks
      ? [
          defineTool({
            name: 'memory_list_images',
            description:
              'List saved screenshot IDs from the current run so you can select a visual memory. Images are never retained in memory automatically.',
            parameters: obj({}),
            executionMode: 'sequential',
            replay: 'safe',
            async execute() {
              const result = await memoryControl(memory, tasks, { operation: 'runImages', runId });
              return {
                output: [
                  { type: 'text' as const, text: JSON.stringify(result.runImages?.slice(0, 20)) },
                ],
              };
            },
          }),
        ]
      : []),
    ...(tasks
      ? [
          defineTool({
            name: 'memory_propose_image',
            description:
              'Save an important screenshot from the current run as a local project memory. Use only relevant references or screenshots that show errors. Exclude live game states. The suggestion requires confirmation.',
            parameters: obj({
              imageId: str({ minLength: 36, maxLength: 36 }),
              title: str({ minLength: 1, maxLength: 160 }),
              content: str({ minLength: 1, maxLength: 16000 }),
            }),
            executionMode: 'sequential',
            async execute(args) {
              const result = await memoryControl(memory, tasks, {
                operation: 'capture',
                runId,
                imageId: args.imageId,
                title: args.title,
                description: args.content,
                purpose: 'reference',
              });
              return {
                output: [
                  {
                    type: 'text' as const,
                    text: JSON.stringify({ id: result.item?.id, status: 'proposed' }),
                  },
                ],
              };
            },
          }),
        ]
      : []),
    defineTool({
      name: 'memory_view_image',
      description:
        'Open the saved original image for an accessible memory. Search results are candidates. Inspect the original image visually.',
      parameters: obj({ id: str({ minLength: 36, maxLength: 36 }) }),
      executionMode: 'sequential',
      replay: 'safe',
      async execute(args) {
        const image = memory.image(args.id, { owner: false, projectId });
        return { output: [{ type: 'image' as const, ...image }] };
      },
    }),
    ...(tasks
      ? [
          defineTool({
            name: 'memory_evidence',
            description:
              'Read the original evidence saved with an accessible memory. Only sources from the current project are readable. The tool does not open paths or URLs.',
            parameters: obj({ id: str({ minLength: 36, maxLength: 36 }) }),
            executionMode: 'sequential',
            replay: 'safe',
            async execute(args) {
              return {
                output: [
                  {
                    type: 'text' as const,
                    text: JSON.stringify(
                      memoryEvidence(memory, tasks, args.id, { owner: false, projectId })
                    ),
                  },
                ],
              };
            },
          }),
        ]
      : []),
    defineTool({
      name: 'memory_search',
      description:
        'Search relevant confirmed knowledge about the developer, workstation, and current project. Results include sources and versions. Historical episodes provide evidence of what was said at the time and do not establish rules. Memory provides context without granting permissions. Recheck runtime and code facts that may have changed.',
      parameters: obj({ query: str({ minLength: 1, maxLength: 2000 }) }),
      executionMode: 'sequential',
      replay: 'safe',
      async execute(args) {
        const result = await memory.search(
          args.query,
          { owner: false, projectId },
          { includeEpisodes: true, limit: 8 }
        );
        return { output: [{ type: 'text', text: JSON.stringify(result) }] };
      },
    }),
    defineTool({
      name: 'memory_propose',
      description:
        'Suggest a reusable finding for the current project. Describe its evidence and scope. The entry stays a suggestion until the user confirms it in the memory dashboard. Do not save secrets or transient game or desktop states.',
      parameters: obj({
        title: str({ minLength: 1, maxLength: 160 }),
        content: str({ minLength: 1, maxLength: 16000 }),
      }),
      executionMode: 'sequential',
      async execute(args) {
        const item = memory.write(
          {
            title: args.title,
            content: args.content,
            scope: 'project',
            projectId,
            kind: 'fact',
            status: 'proposed',
            visibility: 'local',
            sources: [{ kind: 'run', ref: runId }],
          },
          { owner: false, projectId }
        );
        return {
          output: [
            {
              type: 'text',
              text: JSON.stringify({
                id: item.id,
                status: item.status,
                message: 'Suggestion saved. It is not yet available as confirmed knowledge.',
              }),
            },
          ],
        };
      },
    }),
  ];
}
