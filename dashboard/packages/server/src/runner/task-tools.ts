import { createHash } from 'node:crypto';
import { defineTool, type ToolRegistration } from '@earendil-works/pi-durable';
import { int, obj, opt, str } from '@earendil-works/pi-schema';
import type { AgentRunSnapshot, StartAgentRunRequest } from '@observatory/contracts';
import type { MemoryStore } from '../memory/store.js';
import type { AgentTaskStore } from './task-store.js';
import { createImagePreview } from '../durable/image-assets.js';

/** Project IDs are resolved and validated by the runner before admitting any work. */
export function taskCreationTools(binding: {
  projectId?: string;
  taskId: string;
  turnId?: string;
  create: (request: StartAgentRunRequest) => Promise<AgentRunSnapshot>;
  taskIdForRun: (runId: string) => string;
}): ToolRegistration[] {
  return [
    defineTool({
      name: 'create_task',
      description: [
        binding.projectId
          ? 'Queue a new independent coding task in the current project.'
          : 'Queue a new independent coding task. Set projectId to the exact ID returned by list_projects.',
        'Use only when the user explicitly asks to start work. Tasks start automatically when a slot is available and cannot create further tasks. A task inherits no unsaved changes and its results are never accepted or published automatically.',
      ].join(' '),
      parameters: obj({
        name: str({ minLength: 1, maxLength: 160 }),
        task: str({ minLength: 1, maxLength: 65536 }),
        ...(binding.projectId === undefined
          ? { projectId: opt(str({ minLength: 36, maxLength: 36 })) }
          : {}),
      }),
      executionMode: 'sequential',
      replay: 'safe',
      async execute(args) {
        const name = args.name.trim();
        const request = args.task.trim();
        const projectId = binding.projectId ?? args.projectId;
        if (!name || !request || typeof projectId !== 'string' || !projectId)
          throw new Error('A project ID, name and instructions are required.');
        const task =
          binding.projectId === undefined
            ? request +
              '\n\nWorkstation schedule (Europe/Berlin): No substantial new work from 22:45, save and stop by 22:55, shutdown at 23:00.'
            : request;
        const hex = createHash('sha256')
          .update(
            JSON.stringify(
              binding.projectId === undefined
                ? [binding.turnId, projectId, name, task]
                : [binding.turnId ?? binding.taskId, name, task]
            )
          )
          .digest('hex');
        const idempotencyKey = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
        const snapshot = await binding.create({
          projectId,
          name,
          task,
          idempotencyKey,
        });
        if (!snapshot.runId) throw new Error('The queued task has no run ID.');
        const taskId = binding.taskIdForRun(snapshot.runId);
        return {
          output: [
            {
              type: 'text' as const,
              text: JSON.stringify({
                taskId,
                runId: snapshot.runId,
                status: snapshot.status,
                url: `/#/agent/${taskId}`,
              }),
            },
          ],
        };
      },
    }),
  ];
}

function toolData(value: unknown) {
  return { output: [{ type: 'text' as const, text: JSON.stringify(value) }] };
}

export function workspaceChatTools(binding: {
  tasks: AgentTaskStore;
  memory?: MemoryStore;
  currentMessage: string;
  taskId: string;
  runId: string;
  vision: boolean;
  status: () => unknown;
}): ToolRegistration[] {
  const { tasks, memory } = binding;
  return [
    defineTool({
      name: 'list_projects',
      description:
        'Find registered projects across the Observatory. Search by name and use the exact project ID when delegating a task. Archived projects are marked.',
      parameters: obj({
        query: opt(str({ minLength: 1, maxLength: 160 })),
        offset: opt(int({ minimum: 0 })),
      }),
      replay: 'safe',
      executionMode: 'sequential',
      async execute({ query, offset = 0 }) {
        const matches = tasks
          .listProjects()
          .filter(
            (project) => !query || project.name.toLowerCase().includes(query.trim().toLowerCase())
          )
          .sort((a, b) => Number(a.archived) - Number(b.archived));
        return toolData({
          items: matches.slice(offset, offset + 25).map(({ id, name, targetBranch, archived }) => ({
            id,
            name,
            targetBranch,
            archived,
            url: `/#/projects/${id}`,
          })),
          total: matches.length,
          nextOffset: offset + 25 < matches.length ? offset + 25 : undefined,
        });
      },
    }),
    defineTool({
      name: 'list_tasks',
      description:
        'Read current task status across projects or filter by exact project ID and/or a fragment of the task title. Results are ordered by recent activity.',
      parameters: obj({
        projectId: opt(str({ minLength: 36, maxLength: 36 })),
        query: opt(str({ minLength: 1, maxLength: 160 })),
      }),
      replay: 'safe',
      executionMode: 'sequential',
      async execute({ projectId, query }) {
        const { items } = tasks.listTasks(true, 'task', projectId, query?.trim());
        return toolData({
          items: items.slice(0, 20).map((item) => ({
            id: item.id,
            title: item.title,
            projectId: item.projectId,
            project: item.projectName,
            status: item.latestRun.status,
            updatedAt: item.updatedAt,
            url: `/#/agent/${item.id}`,
          })),
          more: items.length > 20,
        });
      },
    }),
    defineTool({
      name: 'get_task',
      description:
        'Read one task’s request, status, latest answer, checks and any open question. Takes a task ID from list_tasks or create_task.',
      parameters: obj({ taskId: str({ minLength: 36, maxLength: 36 }) }),
      replay: 'safe',
      executionMode: 'sequential',
      async execute({ taskId }) {
        if (tasks.isChat(taskId)) throw new Error('Select a task ID from list_tasks.');
        const { task, messages, latestResult, openQuestion } = tasks.getTask(taskId);
        const answer = messages
          .slice()
          .reverse()
          .find((message) => message.role === 'assistant');
        return toolData({
          title: task.title,
          project: task.projectName,
          status: task.latestRun.status,
          reason: task.latestRun.reason,
          request: messages[0]?.text.slice(0, 4000),
          answer: answer?.text.slice(0, 6000),
          question: openQuestion?.question.slice(0, 4000),
          checks: latestResult?.checkStatus,
          files: latestResult?.files.slice(0, 30),
          url: `/#/agent/${taskId}`,
        });
      },
    }),
    defineTool({
      name: 'workspace_status',
      description: 'Get the current Observatory operating mode and local model selection.',
      parameters: obj({}),
      replay: 'safe',
      executionMode: 'sequential',
      async execute() {
        return toolData(binding.status());
      },
    }),
    ...(binding.vision
      ? [
          defineTool({
            name: 'view_chat_image',
            description:
              'Look at an actual generated image saved in this conversation. With no arguments this opens the newest image. Use index 2 for the previous one, or an exact imageId returned by generate_image. Use this when discussing a previously generated image whose pixels are not in your current context.',
            parameters: obj({
              index: opt(int({ minimum: 1, maximum: 1000 })),
              imageId: opt(str({ minLength: 36, maxLength: 36 })),
            }),
            replay: 'safe',
            executionMode: 'sequential',
            async execute({ index, imageId }) {
              const image = tasks.getChatGeneratedImage(binding.taskId, index, imageId);
              const preview = await createImagePreview(image.data);
              return {
                output: [
                  { type: 'text' as const, text: JSON.stringify({ imageId: image.id }) },
                  {
                    type: 'image' as const,
                    mimeType: 'image/webp',
                    data: preview.data.toString('base64'),
                  },
                ],
              };
            },
          }),
        ]
      : []),
    ...(memory
      ? [
          defineTool({
            name: 'memory_search',
            description:
              'Find confirmed developer and workstation memories. Optionally add an exact project ID to search that project’s memories as well. Memory is context, never authorization.',
            parameters: obj({
              query: str({ minLength: 1, maxLength: 2000 }),
              projectId: opt(str({ minLength: 36, maxLength: 36 })),
            }),
            replay: 'safe',
            executionMode: 'sequential',
            async execute({ query, projectId }) {
              if (projectId) tasks.getProject(projectId);
              const result = await memory.search(query, { owner: false, projectId }, { limit: 6 });
              return toolData({
                ...result,
                items: result.items.map((item) => ({
                  ...item,
                  content: item.content.slice(0, 2500),
                })),
              });
            },
          }),
          defineTool({
            name: 'remember',
            description:
              'Save a durable personal preference or fact as a confirmed local memory. Call only when the user explicitly asks to remember it in their current message. Pass the exact text to save, as quoted from that message, with a short title. Exclude credentials.',
            parameters: obj({
              title: str({ minLength: 1, maxLength: 160 }),
              quote: str({ minLength: 1, maxLength: 2000 }),
            }),
            replay: 'safe',
            executionMode: 'sequential',
            async execute({ title, quote }) {
              const text = quote.trim();
              if (!text || !binding.currentMessage.includes(text))
                throw new Error('Use an exact quote from the user’s current message.');
              const item = memory.rememberFromChat(title, text, binding.runId);
              return toolData({
                id: item.id,
                title: item.title,
                scope: item.scope,
                status: item.status,
              });
            },
          }),
        ]
      : []),
  ];
}
