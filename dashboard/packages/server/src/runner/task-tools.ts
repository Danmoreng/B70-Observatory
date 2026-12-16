import { imageBackend } from '../engine/ideogram.js';
import type { EnginePolicy } from '../engine/mode.js';
import { createHash } from 'node:crypto';
import { defineTool, type ToolRegistration } from '@earendil-works/pi-durable';
import { arr, int, obj, opt, str } from '@earendil-works/pi-schema';
import {
  AgentInputFilesSchema,
  MAX_AGENT_FILES,
  type AgentProject,
  type AgentRunSnapshot,
  type CancelAgentRunRequest,
  type CreateAgentProjectRequest,
  type StartAgentRunRequest,
} from '@observatory/contracts';
import type { MemoryStore } from '../memory/store.js';
import type { AgentTaskStore } from './task-store.js';
import { createImagePreview } from '../durable/image-assets.js';

function toolRequestId(fields: readonly string[]): string {
  const hex = createHash('sha256').update(JSON.stringify(fields)).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Project IDs are resolved and validated by the runner before admitting any work. */
export function taskCreationTools(binding: {
  projectId?: string;
  taskId: string;
  turnId?: string;
  create: (request: StartAgentRunRequest) => Promise<AgentRunSnapshot>;
  taskIdForRun: (runId: string) => string;
  getAttachment?: (attachmentId: string) => { name: string; data: Buffer };
  getTaskAttachment?: (taskId: string, attachmentId: string) => { name: string; data: Buffer };
}): ToolRegistration[] {
  return [
    defineTool({
      name: 'create_task',
      description: [
        binding.projectId
          ? 'Queue a new independent coding task in the current project.'
          : 'Queue a new independent coding task. Set projectId to the exact ID returned by list_projects.',
        'Use only when the user explicitly asks to start work. Tasks start automatically when a slot is available and cannot create further tasks. A task inherits no unsaved changes and its results are never accepted or published automatically.',
        ...(binding.getAttachment
          ? [
              'To hand off existing images or files, supply attachmentIds from list_chat_attachments. The task gets the original bytes as read-only files under /task-inputs.',
            ]
          : []),
        ...(binding.getTaskAttachment
          ? [
              'To use files from another task, supply its attachmentTaskId and attachmentIds from list_task_attachments. To repeat a task with its original instructions and inputs, use repeat_task.',
            ]
          : []),
      ].join(' '),
      parameters: obj({
        name: str({ minLength: 1, maxLength: 160 }),
        task: str({ minLength: 1, maxLength: 65536 }),
        ...(binding.projectId === undefined
          ? { projectId: opt(str({ minLength: 36, maxLength: 36 })) }
          : {}),
        ...(binding.getAttachment
          ? {
              attachmentIds: opt(
                arr(str({ minLength: 36, maxLength: 36 }), { maxItems: MAX_AGENT_FILES })
              ),
            }
          : {}),
        ...(binding.getTaskAttachment
          ? { attachmentTaskId: opt(str({ minLength: 36, maxLength: 36 })) }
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
        const attachmentTaskId =
          typeof args.attachmentTaskId === 'string' ? args.attachmentTaskId : undefined;
        const getTaskAttachment = binding.getTaskAttachment;
        const getAttachment =
          attachmentTaskId && getTaskAttachment
            ? (id: string) => getTaskAttachment(attachmentTaskId, id)
            : binding.getAttachment;
        const attachmentIds = Array.isArray(args.attachmentIds)
          ? [...new Set<string>(args.attachmentIds)]
          : [];
        if (attachmentTaskId && attachmentIds.length === 0)
          throw new Error('Provide attachment IDs from the selected task.');
        const files = getAttachment
          ? attachmentIds.map((id) => {
              const file = getAttachment(id);
              return { name: file.name, data: file.data.toString('base64') };
            })
          : [];
        if (files.length) AgentInputFilesSchema.parse(files);
        const task =
          binding.projectId === undefined
            ? request +
              '\n\nWorkstation schedule (Europe/Berlin): No substantial new work from 22:45, save and stop by 22:55, shutdown at 23:00.'
            : request;
        const idempotencyKey = toolRequestId(
          binding.projectId === undefined
            ? [
                binding.turnId ?? binding.taskId,
                projectId,
                name,
                task,
                ...attachmentIds,
                ...(attachmentTaskId ? [attachmentTaskId] : []),
              ]
            : [binding.turnId ?? binding.taskId, name, task]
        );
        const snapshot = await binding.create({
          projectId,
          name,
          task,
          idempotencyKey,
          ...(files.length ? { files } : {}),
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
                ...(files.length ? { attachments: files.map(({ name }) => name) } : {}),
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

export type RepeatTaskRequest = {
  taskId: string;
  name?: string;
  newProjectName?: string;
  idempotencyKey: string;
};

export function workspaceChatTools(binding: {
  tasks: AgentTaskStore;
  memory?: MemoryStore;
  currentMessage: string;
  taskId: string;
  runId: string;
  vision: boolean;
  status: () => EnginePolicy;
  turnId: string;
  createProject: (request: CreateAgentProjectRequest) => Promise<AgentProject>;
  repeat: (request: RepeatTaskRequest) => Promise<unknown>;
  cancel: (request: CancelAgentRunRequest) => Promise<AgentRunSnapshot>;
}): ToolRegistration[] {
  const { tasks, memory } = binding;
  return [
    defineTool({
      name: 'render_html',
      description:
        'Render a self-contained HTML and CSS preview directly in this chat. Use for mockups, diagrams, tables, or reports when useful. Write a responsive HTML fragment with optional style tags. The canvas is transparent and matches the dark chat; leave the overall background transparent, and prefer the provided --text, --dim, --accent, --panel, and --border CSS colors. Add a background only inside a component if it helps. The chat automatically sizes the preview to its content. Use width-based responsive layouts and avoid viewport-based heights. No JavaScript, forms, navigation, or external assets. The preview is isolated and persists in the current turn. Keep a short plain-text explanation in the reply.',
      parameters: obj({
        title: str({ minLength: 1, maxLength: 100 }),
        html: str({ minLength: 1, maxLength: 16384 }),
        height: opt(int({ minimum: 120, maximum: 640 })),
      }),
      replay: 'safe',
      executionMode: 'sequential',
      async execute({ title, html, height = 300 }) {
        const preview = tasks.saveChatHtml(
          binding.taskId,
          binding.runId,
          title.trim(),
          height,
          html.trim()
        );
        return toolData({ id: preview.id, renderedInChat: true });
      },
    }),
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
            runId: item.latestRun.id,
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
          runId: task.latestRun.id,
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
      description:
        'Check current operating mode, text models and image generation tool, engine, model and layout support.',
      parameters: obj({}),
      replay: 'safe',
      executionMode: 'sequential',
      async execute() {
        const { model, models, ...status } = binding.status();
        return toolData({
          ...status,
          textModel: model,
          textModels: models,
          imageGeneration: status.imageTools
            ? {
                tool: 'generate_image',
                ...imageBackend,
                layout: true,
                boundingBoxes: true,
                styling: true,
              }
            : null,
        });
      },
    }),
    defineTool({
      name: 'list_chat_attachments',
      description:
        'List files uploaded to this chat and saved images, newest first. Use an exact attachment ID to inspect it or pass it to create_task. The list includes earlier days.',
      parameters: obj({ offset: opt(int({ minimum: 0 })) }),
      replay: 'safe',
      executionMode: 'sequential',
      async execute({ offset = 0 }) {
        return toolData(tasks.listChatAttachments(binding.taskId, offset));
      },
    }),
    defineTool({
      name: 'list_task_attachments',
      description:
        'List saved images and file attachments of a coding task from list_tasks. Use the exact attachment IDs and that task ID in create_task to pass selected files to new work.',
      parameters: obj({
        taskId: str({ minLength: 36, maxLength: 36 }),
        offset: opt(int({ minimum: 0 })),
      }),
      replay: 'safe',
      executionMode: 'sequential',
      async execute({ taskId, offset = 0 }) {
        return toolData(tasks.listTaskAttachments(taskId, offset));
      },
    }),
    defineTool({
      name: 'repeat_task',
      description: [
        'When the user explicitly asks to rerun or recreate a coding task, use its exact task ID from list_tasks. Queues a fresh task from the original Git revision with the original instructions, reference images and uploaded files.',
        'Omit newProjectName to reuse the registered project, or set it to create a separate local app project from the same starting revision. The original task and its workspace are untouched. Do not recreate the instructions manually or ask the user to upload stored images again.',
      ].join(' '),
      parameters: obj({
        taskId: str({ minLength: 36, maxLength: 36 }),
        name: opt(str({ minLength: 1, maxLength: 160 })),
        newProjectName: opt(str({ minLength: 1, maxLength: 160 })),
      }),
      replay: 'safe',
      executionMode: 'sequential',
      async execute({ taskId, name, newProjectName }) {
        const idempotencyKey = toolRequestId([
          binding.turnId,
          'repeat',
          taskId,
          name?.trim() ?? '',
          newProjectName?.trim() ?? '',
        ]);
        return toolData(
          await binding.repeat({
            taskId,
            ...(name === undefined ? {} : { name: name.trim() }),
            ...(newProjectName === undefined ? {} : { newProjectName: newProjectName.trim() }),
            idempotencyKey,
          })
        );
      },
    }),
    defineTool({
      name: 'read_chat_file',
      description:
        'Read an uploaded UTF-8 text file from this chat. Returns up to 12,000 characters, with an offset for the next chunk. Binary files can be passed to a task by ID.',
      parameters: obj({
        attachmentId: str({ minLength: 36, maxLength: 36 }),
        offset: opt(int({ minimum: 0 })),
      }),
      replay: 'safe',
      executionMode: 'sequential',
      async execute({ attachmentId, offset = 0 }) {
        const file = tasks.getChatAttachment(binding.taskId, attachmentId);
        if (file.mimeType || file.data.includes(0)) throw new Error('This attachment is binary.');
        const text = new TextDecoder('utf-8', { fatal: true }).decode(file.data);
        const end = offset + 12_000;
        return toolData({
          name: file.name,
          text: text.slice(offset, end),
          nextOffset: end < text.length ? end : undefined,
        });
      },
    }),
    defineTool({
      name: 'create_app_project',
      description:
        'Create a local empty app project when the user explicitly requests a new standalone app or website. Use its ID to start a coding task. It stays local and is not published.',
      parameters: obj({ name: str({ minLength: 1, maxLength: 160 }) }),
      replay: 'safe',
      executionMode: 'sequential',
      async execute({ name }) {
        const idempotencyKey = toolRequestId([binding.turnId, 'app', name.trim()]);
        const project = await binding.createProject({
          name,
          source: { kind: 'app' },
          idempotencyKey,
        });
        return toolData({ id: project.id, name: project.name, url: `/#/projects/${project.id}` });
      },
    }),
    defineTool({
      name: 'cancel_task',
      description:
        'Cancel a specific queued or running coding task run. Only use when the user explicitly asks to stop it. Get the exact task ID and run ID from list_tasks or get_task first.',
      parameters: obj({
        taskId: str({ minLength: 36, maxLength: 36 }),
        runId: str({ minLength: 36, maxLength: 36 }),
      }),
      replay: 'safe',
      executionMode: 'sequential',
      async execute({ taskId, runId }) {
        if (tasks.isChat(taskId)) throw new Error('Select a coding task.');
        const { task } = tasks.getTask(taskId);
        const run = task.latestRun;
        if (run.id !== runId) throw new Error('The task has advanced to another run.');
        if (!['queued', 'starting', 'running'].includes(run.status))
          return toolData({ taskId, status: run.status });
        const idempotencyKey = toolRequestId([binding.turnId, 'cancel', run.id]);
        const snapshot = await binding.cancel({
          runId: run.id,
          expectedRunVersion: run.version,
          expectedTaskVersion: task.version,
          idempotencyKey,
        });
        return toolData({ taskId, status: snapshot.status });
      },
    }),
    ...(binding.vision
      ? [
          defineTool({
            name: 'view_chat_image',
            description:
              'Inspect an image saved in this conversation. With no arguments this opens the newest generated image. Use index 2 for the previous generated image, or use an exact imageId from list_chat_attachments or generate_image.',
            parameters: obj({
              index: opt(int({ minimum: 1, maximum: 1000 })),
              imageId: opt(str({ minLength: 36, maxLength: 36 })),
            }),
            replay: 'safe',
            executionMode: 'sequential',
            async execute({ index, imageId }) {
              const image = imageId
                ? tasks.getChatAttachment(binding.taskId, imageId)
                : tasks.getChatGeneratedImage(binding.taskId, index, imageId);
              if (!image.mimeType) throw new Error('Choose a saved image from this chat.');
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
