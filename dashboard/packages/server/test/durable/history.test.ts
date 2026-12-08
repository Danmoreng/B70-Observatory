import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  type TranscriptContext,
} from '@earendil-works/pi-ai';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createRegistry, Harness } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { DurableAgentManager } from '../../src/durable/manager.js';
import { AgentTaskStore, WORKSPACE_CHAT_PROJECT } from '../../src/runner/task-store.js';

it('retains history beyond the Pi 1.5 live window and a context reset after reopening', async () => {
  const root = await mkdtemp(join(tmpdir(), 'b70-durable-history-'));
  const storagePath = join(root, 'conversation.sqlite');
  const faux = fauxProvider({ tokensPerSecond: Infinity });
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([fauxAssistantMessage('Continued from saved history.')]);
  const seed = await Harness.open(
    await openNodeSqliteStorage(storagePath),
    { models, registry: createRegistry() },
    context
  );
  const conversation = await seed.root(context, {
    agent: { model: { provider: faux.provider.id, modelId: faux.getModel().id } },
  });
  await conversation.commit(async (tx) => {
    for (let index = 0; index < 130; index++) {
      await tx.appendEntry(conversation.id, {
        kind: index === 90 ? 'pi.reset' : 'b70.input',
        ...(index === 90 ? { head: 'self' as const } : {}),
        model: [{ role: 'user', content: `History ${index}`, timestamp: index + 1 }],
      });
    }
  }, context);
  await seed.close(context);
  const manager = new DurableAgentManager({
    runId: randomUUID(),
    requestId: randomUUID(),
    provider: faux.provider.id,
    model: faux.getModel().id,
    thinkingLevel: 'off',
    models,
    storagePath,
    instructions: 'History fixture',
    env: {
      cwd: '/workspace',
      exec: async () => ({ ok: false, error: 'No project instructions in fixture' }),
    } as unknown as ExecutionEnv,
    browser: false,
    closeEnvironment: async () => {},
  });
  try {
    await manager.start({ task: 'Continue the saved conversation.' });
    await vi.waitFor(() => expect(['settled', 'failed']).toContain(manager.snapshot().status));
    expect(manager.snapshot().status, manager.snapshot().reason).toBe('settled');
    const trace = manager.snapshot().timeline;
    for (let index = 0; index < 130; index++) {
      expect(
        trace.some((item) => item.text === `History ${index}`),
        `History ${index}`
      ).toBe(true);
    }
    expect(trace.at(-1)?.text).toBe('Continued from saved history.');
  } finally {
    await manager.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('restores a chat message cancelled before dispatch as context without running or duplicating it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'b70-cancelled-chat-'));
  const storagePath = join(root, 'conversation.sqlite');
  const tasks = new AgentTaskStore(join(root, 'tasks.sqlite'));
  const profile = { profileId: 'durable-v1', baseRevision: '0'.repeat(40), enqueue: true };
  const cancelledText = 'Create a portfolio using the attached moon image.';
  const image = {
    mimeType: 'image/png' as const,
    data: (
      await readFile(new URL('../../../runner/test/fixtures/desktop/blank.png', import.meta.url))
    ).toString('base64'),
    label: 'Moon',
  };
  try {
    tasks.seedWorkspaceChat();
    const cancelled = tasks.acceptRun(
      { task: cancelledText, purpose: 'chat', images: [image] },
      { ...profile, projectId: WORKSPACE_CHAT_PROJECT }
    );
    tasks.updateRunStatus(cancelled.runId, 'cancelled', 'Cancelled by user.');
    const faux = fauxProvider({ tokensPerSecond: Infinity });
    const models = createModels();
    models.setProvider(faux.provider);
    const responses = vi.fn((request: TranscriptContext) => {
      const historicalMessages = request.messages.filter(
        (message) =>
          message.role === 'user' && JSON.stringify(message.content).includes(cancelledText)
      );
      expect(historicalMessages).toHaveLength(1);
      expect(historicalMessages[0]).toMatchObject({
        content: [
          { type: 'text', text: expect.stringContaining('cancelled before start') },
          { type: 'image', data: image.data },
        ],
      });
      return fauxAssistantMessage('We can continue with the moon portfolio.');
    });
    faux.setResponses([responses, responses]);
    for (const [index, task] of [
      'Continue with that request.',
      'What were we discussing?',
    ].entries()) {
      const accepted = tasks.acceptContinuation(
        { taskId: cancelled.taskId, message: task, idempotencyKey: randomUUID() },
        profile
      );
      const pendingHistory = tasks.cancelledChatMessages(cancelled.taskId, accepted.turnId);
      expect(pendingHistory.map(({ turnId }) => turnId)).toEqual([cancelled.turnId]);
      tasks.markStarting(accepted, 'test');
      tasks.updateRunStatus(accepted.runId, 'running', undefined, new Date(), 'test');
      const manager = new DurableAgentManager({
        runId: accepted.runId,
        requestId: accepted.turnId,
        provider: faux.provider.id,
        model: faux.getModel().id,
        thinkingLevel: 'off',
        models,
        storagePath,
        instructions: 'Workspace chat fixture',
        env: { cwd: '/workspace' } as ExecutionEnv,
        chat: true,
        workspaceChat: true,
        cancelledChatMessages: pendingHistory.map((message) => ({
          ...message,
          loadImages: () => tasks.queuedRun(message.runId)?.input.images,
        })),
        browser: false,
        closeEnvironment: async () => {},
      });
      try {
        await manager.start({ task });
        await vi.waitFor(() => expect(['settled', 'failed']).toContain(manager.snapshot().status));
        expect(manager.snapshot().status, manager.snapshot().reason).toBe('settled');
        expect(manager.snapshot().timeline.some((item) => item.text?.includes(cancelledText))).toBe(
          false
        );
        expect(responses).toHaveBeenCalledTimes(index + 1);
        tasks.updateRunStatus(accepted.runId, 'completed', undefined, new Date(), 'test');
      } finally {
        await manager.close();
      }
    }
    expect(tasks.snapshotForRun(cancelled.runId).status).toBe('cancelled');
  } finally {
    tasks.close();
    await rm(root, { recursive: true, force: true });
  }
});
