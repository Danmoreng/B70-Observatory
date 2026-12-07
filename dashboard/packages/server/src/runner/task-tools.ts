import { createHash } from 'node:crypto';
import { defineTool, type ToolRegistration } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';
import type { AgentRunSnapshot, StartAgentRunRequest } from '@observatory/contracts';

/** No control token, repository selection or host execution capability enters the model. */
export function taskCreationTools(binding: {
  projectId: string;
  taskId: string;
  turnId?: string;
  create: (request: StartAgentRunRequest) => Promise<AgentRunSnapshot>;
  taskIdForRun: (runId: string) => string;
}): ToolRegistration[] {
  return [
    defineTool({
      name: 'create_task',
      description:
        'Queue a new independent coding task in the current project. Use only when the user explicitly asks to create or start new tasks. They start automatically when an agent slot is available, inherit no unsaved changes from this run, and cannot create further tasks. Results are never accepted or published automatically. Repeating the same title and instructions in the same context returns the same task.',
      parameters: obj({
        name: str({ minLength: 1, maxLength: 160 }),
        task: str({ minLength: 1, maxLength: 65536 }),
      }),
      executionMode: 'sequential',
      replay: 'safe',
      async execute(args) {
        const name = args.name.trim();
        const task = args.task.trim();
        if (!name || !task) throw new Error('Name and task must not be empty.');
        const hex = createHash('sha256')
          .update(JSON.stringify([binding.turnId ?? binding.taskId, name, task]))
          .digest('hex');
        const idempotencyKey = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
        const snapshot = await binding.create({
          projectId: binding.projectId,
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

export function listChatTasks(list: () => unknown): ToolRegistration[] {
  return [
    defineTool({
      name: 'list_tasks',
      description: 'Read recent tasks and their current status in this chat’s project.',
      parameters: obj({}),
      replay: 'safe',
      executionMode: 'sequential',
      async execute() {
        return { output: [{ type: 'text', text: JSON.stringify(list()) }] };
      },
    }),
  ];
}
