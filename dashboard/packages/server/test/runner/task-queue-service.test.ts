import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QWEN4_XE_SERVE, type AgentRunSnapshot } from '@observatory/contracts';
import { createWorkspaceSnapshot } from '@observatory/runner';
import { IsolatedAgentService } from '../../src/runner/service.js';
import { AgentTaskStore, type AcceptedRun } from '../../src/runner/task-store.js';
import { loadRunnerConfig } from '../../src/runner/config.js';
import { taskCreationTools, workspaceChatTools } from '../../src/runner/task-tools.js';

const roots: string[] = [];
const services: IsolatedAgentService[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) await service.close();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture(images = false, env: Record<string, string> = {}) {
  vi.setSystemTime(new Date('2026-11-12T14:00:00Z'));
  const root = mkdtempSync(join(tmpdir(), 'b70-queue-service-'));
  roots.push(root);
  const repository = join(root, 'repo');
  const stateRoot = join(root, 'runs');
  mkdirSync(repository);
  mkdirSync(stateRoot);
  execFileSync('/usr/bin/git', ['init', '-q', '-b', 'main', repository]);
  writeFileSync(join(repository, 'README.md'), 'Fixture\n');
  execFileSync('/usr/bin/git', ['-C', repository, 'add', '.']);
  execFileSync('/usr/bin/git', [
    '-C',
    repository,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@invalid',
    '-c',
    'commit.gpgSign=false',
    'commit',
    '-qm',
    'fixture',
  ]);
  const config = loadRunnerConfig({
    B70_RUNNER_CONTROL_TOKEN: 'a'.repeat(64),
    ...(images
      ? { B70_RUNNER_IMAGE_GENERATION_ENABLED: '1', B70_RUNNER_GATEWAY_TOKEN: 'test-gateway-token' }
      : {}),
    B70_RUNNER_REPOSITORY: repository,
    B70_RUNNER_STATE_ROOT: stateRoot,
    B70_RUNNER_SUPPORT_ROOT: root,
    B70_RUNNER_AGENT_RUNTIME_ROOT: root,
    B70_RUNNER_PROFILE_ROOT: root,
    B70_RUNNER_DEPENDENCY_ROOT: root,
    B70_RUNNER_REVISION: 'a'.repeat(40),
    B70_RUNNER_MAX_ACTIVE_RUNS: '2',
    B70_RUNNER_ENGINE: 'pi-durable',
    ...env,
  });
  const store = new AgentTaskStore(join(root, 'tasks.sqlite'));
  const project = store.registerProject({
    name: 'Fixture',
    repositoryPath: repository,
    targetBranch: 'main',
    workdir: '.',
    editPaths: ['.'],
    checks: [],
  });
  const relay = { register() {}, revoke() {}, async start() {}, async close() {} };
  const service = new IsolatedAgentService(config, relay, store);
  services.push(service);
  const health = vi.fn(async () => new Response('', { status: 503 }));
  vi.stubGlobal('fetch', health);
  return { root, config, store, project, service, health, relay };
}
// Model/tool execution is the boundary under test: stand in for the sandbox, keep real admission/storage/dispatch.
function captureLaunch(service: IsolatedAgentService, store: AgentTaskStore) {
  const launch = vi.spyOn(
    service as unknown as { launchAccepted: (run: AcceptedRun) => Promise<AgentRunSnapshot> },
    'launchAccepted'
  );
  launch.mockImplementation(async (accepted) => {
    store.database
      .prepare(
        "UPDATE agent_runs SET status='running' WHERE id=? AND status IN ('queued','starting')"
      )
      .run(accepted.runId);
    return store.snapshotForRun(accepted.runId);
  });
  return launch;
}
describe('task queue service', () => {
  it('uses one workspace conversation, keeps retries stable and preserves old project chats', async () => {
    const { store, service, project } = fixture();
    const legacy = store.acceptRun(
      { task: 'Former project chat', purpose: 'chat' },
      {
        projectId: project.id,
        profileId: 'durable-v1',
        baseRevision: 'a'.repeat(40),
      }
    );
    const message = { purpose: 'chat' as const, task: 'Hello', idempotencyKey: randomUUID() };
    const first = await service.start(message);
    expect(await service.start(message)).toMatchObject({ runId: first.runId });
    const chat = (await service.listTasks('chat')).items[0]!;
    expect(chat.chatScope).toBe('workspace');
    expect((await service.listProjects()).map((item) => item.id)).toEqual([project.id]);
    expect(store.chatTranscript(legacy.taskId).items[0]?.text).toBe('Former project chat');
    await expect(service.start({ ...message, projectId: project.id })).rejects.toThrow(
      'no project binding'
    );
    await expect(
      service.continueTask({
        taskId: legacy.taskId,
        message: 'New message',
        idempotencyKey: randomUUID(),
      })
    ).rejects.toThrow('read-only');
    await service.cancel({
      runId: chat.latestRun.id,
      expectedRunVersion: chat.latestRun.version,
      expectedTaskVersion: chat.version,
      idempotencyKey: randomUUID(),
    });
    const followup = { ...message, task: 'Second turn', idempotencyKey: randomUUID() };
    const next = await service.start(followup);
    expect(next.runId).not.toBe(first.runId);
    expect(await service.start(followup)).toMatchObject({ runId: next.runId });
    expect(store.chatTranscript(chat.id).items.map((item) => item.text)).toEqual([
      'Hello',
      'Second turn',
    ]);
    expect(
      (await service.listTasks('chat')).items.filter((item) => item.chatScope === 'workspace')
    ).toHaveLength(1);
    expect((await service.listTasks()).items).toHaveLength(0);
  });

  it('acknowledges storage immediately without model or workspace work while the engine is unavailable', async () => {
    const { root, store, service, health } = fixture();
    const launch = captureLaunch(service, store);
    const key = randomUUID();
    const snapshot = await service.start({
      name: 'First',
      task: 'First task',
      idempotencyKey: key,
    });
    expect(snapshot.status).toBe('queued');
    expect(snapshot.activeRuns).toBe(0);
    expect(
      (await service.start({ name: 'First', task: 'First task', idempotencyKey: key })).runId
    ).toBe(snapshot.runId);
    await service.resumeDurableWork();
    expect(health).toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
    expect(store.occupiedRunCount()).toBe(0);
    expect(store.listTasks().items).toHaveLength(1);
    expect(readdirSync(join(root, 'runs'))).toEqual([]);
  });

  it('serializes competing dispatcher wakes, claims two FIFO, and fills a free slot without losing the backlog', async () => {
    const { store, service, health } = fixture();
    const launch = captureLaunch(service, store);
    const snapshots = [];
    for (let i = 0; i < 5; i++)
      snapshots.push(await service.start({ name: `Task ${i}`, task: `Task ${i}` }));
    health.mockImplementation(async () => new Response('ok'));
    await Promise.all([
      service.resumeDurableWork(),
      service.resumeDurableWork(),
      service.resumeDurableWork(),
    ]);
    expect(launch.mock.calls.map((call) => call[0].runId)).toEqual(
      snapshots.slice(0, 2).map((snapshot) => snapshot.runId)
    );
    expect(store.occupiedRunCount()).toBe(2);
    store.database
      .prepare("UPDATE agent_runs SET status='completed' WHERE id=?")
      .run(snapshots[0]!.runId!);
    await service.resumeDurableWork();
    expect(launch.mock.calls.map((call) => call[0].runId)).toEqual(
      snapshots.slice(0, 3).map((snapshot) => snapshot.runId)
    );
    expect(store.occupiedRunCount()).toBe(2);
  });

  it('uses the single-slot xe-serve limit for admissions and queue dispatch', async () => {
    const { store, health, service } = fixture(false, {
      B70_RUNNER_TEXT_RECIPES: '1',
      B70_RUNNER_XE_SERVE: '1',
      B70_RUNNER_XE_SERVE_MAX_CONCURRENT: '1',
      B70_RUNNER_MODEL: QWEN4_XE_SERVE,
    });
    const launch = captureLaunch(service, store);
    const first = await service.start({ name: 'First', task: 'First' });
    const second = await service.start({ name: 'Second', task: 'Second' });
    expect(first.maxActiveRuns).toBe(1);
    health.mockImplementation(async () => new Response('ok'));
    await service.resumeDurableWork();
    expect(launch.mock.calls.map(([run]) => run.runId)).toEqual([first.runId]);
    store.database.prepare("UPDATE agent_runs SET status='completed' WHERE id=?").run(first.runId!);
    await service.resumeDurableWork();
    expect(launch.mock.calls.map(([run]) => run.runId)).toEqual([first.runId, second.runId]);
  });

  it('cancels a queued request through the public service without a manager or sandbox', async () => {
    const { store, service, health } = fixture();
    const launch = captureLaunch(service, store);
    const snapshot = await service.start({ name: 'Cancel', task: 'Cancel' });
    const summary = store.listTasks().items[0]!;
    const request = {
      runId: snapshot.runId!,
      expectedRunVersion: summary.latestRun.version,
      expectedTaskVersion: summary.version,
      idempotencyKey: randomUUID(),
    };
    expect((await service.cancel(request)).status).toBe('cancelled');
    expect((await service.cancel(request)).status).toBe('cancelled');
    health.mockImplementation(async () => new Response('ok'));
    await service.resumeDurableWork();
    expect(launch).not.toHaveBeenCalled();
  });

  it('starts queued work after 22:45', async () => {
    const { service, store, health } = fixture();
    const launch = captureLaunch(service, store);
    health.mockImplementation(async () => new Response('ok'));
    vi.setSystemTime(new Date('2026-11-12T21:46:00Z'));
    expect((await service.start({ name: 'Late task', task: 'Late task' })).status).toBe('queued');
    await service.resumeDurableWork();
    expect(launch).toHaveBeenCalledTimes(1);
    expect(store.occupiedRunCount()).toBe(1);
  });

  it('stores work during the checkpoint window for the next working day', async () => {
    const { service, store, health } = fixture();
    const launch = captureLaunch(service, store);
    health.mockImplementation(async () => new Response('ok'));
    vi.setSystemTime(new Date('2026-11-12T21:54:30Z'));
    expect((await service.start({ name: 'Tomorrow', task: 'Tomorrow' })).status).toBe('queued');
    await service.resumeDurableWork();
    expect(health).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
    vi.setSystemTime(new Date('2026-11-13T08:00:00Z'));
    await service.resumeDurableWork();
    expect(launch).toHaveBeenCalledTimes(1);
    expect(store.occupiedRunCount()).toBe(1);
  });

  it('recovers a claim interrupted before active.json was written and preserves the remaining queue on restart', async () => {
    const { root, config, service, store, relay } = fixture();
    const first = await service.start({ name: 'Interrupted claim', task: 'Keep me' });
    const second = await service.start({ name: 'Still waiting', task: 'Keep me too' });
    store.claimNextQueuedRun(2, 'old-owner');
    store.recoverInterrupted();
    await service.close();
    services.splice(services.indexOf(service), 1);
    const reopened = new AgentTaskStore(join(root, 'tasks.sqlite'));
    const next = new IsolatedAgentService(config, relay, reopened);
    services.push(next);
    const launch = captureLaunch(next, reopened);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('ok'))
    );
    await next.resumeDurableWork();
    expect(launch.mock.calls.map((call) => call[0].runId)).toEqual([first.runId, second.runId]);
    expect(reopened.occupiedRunCount()).toBe(2);
  });

  it.each(['manual', 'budget', 'expired'] as const)(
    'does not automatically resume a saved conversation after %s',
    async (pause) => {
      const { root, config, service, store, relay } = fixture();
      const first = await service.start({
        name: 'Paused task',
        task: 'Stay paused',
        durationMinutes: 30,
      });
      const queued = store.claimNextQueuedRun(2, 'old-owner')!;
      store.recoverInterrupted();
      const directory = join(root, 'durable', queued.accepted.taskId);
      mkdirSync(directory, { recursive: true });
      writeFileSync(
        join(directory, 'active.json'),
        JSON.stringify({
          accepted: queued.accepted,
          input: queued.input,
          projectId: queued.accepted.projectId,
          ...(pause === 'expired' ? {} : { suspended: pause }),
        })
      );
      if (pause === 'expired') vi.setSystemTime(new Date('2026-11-12T14:35:00Z'));
      await service.close();
      services.splice(services.indexOf(service), 1);
      const reopened = new AgentTaskStore(join(root, 'tasks.sqlite'));
      const next = new IsolatedAgentService(config, relay, reopened);
      services.push(next);
      const launch = captureLaunch(next, reopened);
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('ok'))
      );
      await next.resumeDurableWork();
      expect(launch).not.toHaveBeenCalled();
      expect(reopened.snapshotForRun(first.runId!).status).toBe('failed');
      expect(reopened.occupiedRunCount()).toBe(0);
    }
  );

  it('gives the agent a project-bound, retry-safe tool which creates distinct durable dashboard tasks', async () => {
    const { service, store, project } = fixture();
    const parent = await service.start({ name: 'Parent', task: 'Create my tasks' });
    const parentId = store.queuedRun(parent.runId!)!.accepted.taskId;
    const tools = taskCreationTools({
      projectId: project.id,
      taskId: parentId,
      create: (request) => service.start(request, parentId),
      taskIdForRun: (runId) => store.queuedRun(runId)!.accepted.taskId,
    });
    const tool = tools[0]!;
    const execute = tool.execute as (
      args: { name: string; task: string },
      api: never,
      context: never
    ) => Promise<unknown>;
    const first = await execute(
      { name: 'One', task: 'Independent work' },
      {} as never,
      {} as never
    );
    const repeated = await execute(
      { name: 'One', task: 'Independent work' },
      {} as never,
      {} as never
    );
    expect(repeated).toEqual(first);
    expect(store.listTasks().items).toHaveLength(2);
    const child = store.listTasks().items.find((task) => task.id !== parentId)!;
    expect(child.projectId).toBe(project.id);
    expect(store.isAgentCreatedTask(child.id)).toBe(true);
    expect(tool.replay).toBe('safe');
  });

  it('delegates from one workspace turn to multiple explicitly chosen projects', async () => {
    const { service, store, project } = fixture();
    const second = store.registerProject({
      name: 'Other project',
      repositoryPath: join(project.repositoryPath, '..', 'other'),
      targetBranch: 'main',
      workdir: '.',
      editPaths: ['.'],
      checks: [],
    });
    const parent = await service.start({ purpose: 'chat', task: 'Delegate to both projects' });
    const { taskId, turnId, runId } = store.queuedRun(parent.runId!)!.accepted;
    const [tool] = taskCreationTools({
      taskId,
      turnId,
      create: async (request) => {
        // Keep real runner validation and use the same test commit in both fixture repositories.
        return service.start(request, taskId, runId);
      },
      taskIdForRun: (id) => store.queuedRun(id)!.accepted.taskId,
    });
    execFileSync('/usr/bin/git', ['clone', '-q', project.repositoryPath, second.repositoryPath]);
    const execute = tool!.execute as (
      args: { projectId?: string; name: string; task: string },
      api: never,
      context: never
    ) => Promise<unknown>;
    const input = { name: 'Same title', task: 'Same request' };
    await expect(execute(input, {} as never, {} as never)).rejects.toThrow('project ID');
    const delegation = { ...input, projectId: project.id };
    const first = await execute(delegation, {} as never, {} as never);
    expect(await execute(delegation, {} as never, {} as never)).toEqual(first);
    expect(await execute({ ...input, projectId: second.id }, {} as never, {} as never)).not.toEqual(
      first
    );
    expect(store.chatTranscript(taskId).items.flatMap((item) => item.taskCards ?? [])).toHaveLength(
      2
    );
    expect(
      store
        .listTasks()
        .items.map((item) => item.projectId)
        .sort()
    ).toEqual([project.id, second.id].sort());
  });

  it('passes selected attachments byte for byte and validates their chat or task of origin', async () => {
    const { service, store, project } = fixture();
    const notes = Buffer.from('Keep the moon image as the hero.');
    const parent = await service.start({
      purpose: 'chat',
      task: 'Here are the portfolio files',
      files: [{ name: 'notes.txt', data: notes.toString('base64') }],
    });
    const { taskId, turnId, runId } = store.queuedRun(parent.runId!)!.accepted;
    const generated = readFileSync(
      new URL('../../../runner/test/fixtures/desktop/blank.png', import.meta.url)
    );
    const picture = store.storeImage(runId, {
      mimeType: 'image/png',
      data: generated,
      label: 'Moon',
    });
    const file = store.chatTranscript(taskId).items[0]!.files![0]!;
    expect(store.listChatAttachments(taskId, 0).items.map(({ id }) => id)).toEqual(
      expect.arrayContaining([picture.id, file.id])
    );

    const other = await service.start({
      task: 'Another task',
      projectId: project.id,
      files: [{ name: 'other.txt', data: notes.toString('base64') }],
    });
    const otherFile = store.inputFileReferences(other.runId!)[0]!;
    const [tool] = taskCreationTools({
      taskId,
      turnId,
      getAttachment: (id) => store.getChatAttachment(taskId, id),
      getTaskAttachment: (sourceTaskId, id) => store.getTaskAttachment(sourceTaskId, id),
      create: (request) => service.start(request, taskId, runId),
      taskIdForRun: (id) => store.queuedRun(id)!.accepted.taskId,
    });
    const execute = tool!.execute as (
      args: {
        projectId: string;
        name: string;
        task: string;
        attachmentIds: string[];
        attachmentTaskId?: string;
      },
      api: never,
      context: never
    ) => Promise<unknown>;
    const delegation = {
      projectId: project.id,
      name: 'Portfolio',
      task: 'Build the site',
      attachmentIds: [file.id, picture.id],
    };
    await expect(
      execute({ ...delegation, attachmentIds: [otherFile.id] }, {} as never, {} as never)
    ).rejects.toThrow('Attachment not found in this chat');
    const result = await execute(delegation, {} as never, {} as never);
    expect(await execute(delegation, {} as never, {} as never)).toEqual(result);
    const links = store.chatTranscript(taskId).items.flatMap((item) => item.taskCards ?? []);
    expect(links).toHaveLength(1);
    const child = store.getTask(links[0]!.id).task;
    const references = store.taskInputFiles(child.id, child.latestRun.id);
    expect(references.map(({ data }) => Buffer.from(data))).toEqual([notes, generated]);
    expect(references.map(({ name }) => name)).toEqual([
      'notes.txt',
      expect.stringMatching(/^chat-image-.*\.png$/),
    ]);
    const otherTaskId = store.queuedRun(other.runId!)!.accepted.taskId;
    expect(store.listTaskAttachments(otherTaskId, 0).items).toMatchObject([{ id: otherFile.id }]);
    const fromTask = {
      ...delegation,
      attachmentTaskId: otherTaskId,
      attachmentIds: [otherFile.id],
    };
    await expect(
      execute({ ...fromTask, attachmentIds: [file.id] }, {} as never, {} as never)
    ).rejects.toThrow('Attachment not found in this task');
    await expect(
      execute({ ...fromTask, attachmentTaskId: taskId }, {} as never, {} as never)
    ).rejects.toThrow('Coding task not found');
    await execute(fromTask, {} as never, {} as never);
    const fromTaskChild = store
      .chatTranscript(taskId)
      .items.flatMap((item) => item.taskCards ?? [])
      .find(({ id }) => id !== child.id)!;
    const copied = store.getTask(fromTaskChild.id).task;
    expect(store.taskInputFiles(copied.id, copied.latestRun.id)).toEqual([
      { name: 'other.txt', data: Uint8Array.from(notes) },
    ]);
  });

  it('replays the original request and images from the initial revision in a new local project', async () => {
    const { service, store, project, config } = fixture();
    const png = readFileSync(
      new URL('../../../runner/test/fixtures/desktop/blank.png', import.meta.url)
    );
    const git = (...args: string[]) =>
      execFileSync('/usr/bin/git', ['-C', project.repositoryPath, ...args], {
        encoding: 'utf8',
      }).trim();
    const commit = (name: string) => {
      git('add', '.');
      git(
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@invalid',
        '-c',
        'commit.gpgSign=false',
        'commit',
        '-qm',
        name
      );
    };
    writeFileSync(join(project.repositoryPath, 'reference.png'), png);
    writeFileSync(join(project.repositoryPath, 'TASK.md'), 'Use the tracked reference image.');
    commit('Original task inputs');
    const baseline = git('rev-parse', 'HEAD');
    const original = await service.start({
      projectId: project.id,
      name: 'Photo site',
      task: 'Build from TASK.md and the supplied design.',
      durationMinutes: 30,
      images: [{ mimeType: 'image/png', data: png.toString('base64'), label: 'Original design' }],
      files: [{ name: 'notes.txt', data: Buffer.from('Original notes').toString('base64') }],
    });
    const sourceId = store.queuedRun(original.runId!)!.accepted.taskId;
    const screenshot = readFileSync(
      new URL('../../../web/public/workspace/observatory-task.png', import.meta.url)
    );
    store.storeImage(original.runId!, {
      mimeType: 'image/png',
      data: screenshot,
      label: 'Tool image',
    });
    store.updateRunStatus(original.runId!, 'failed', 'fixture');
    await service.continueTask({
      taskId: sourceId,
      message: 'A later request with different reference metadata',
      idempotencyKey: randomUUID(),
      images: [{ mimeType: 'image/png', data: png.toString('base64'), label: 'Later design' }],
    });
    writeFileSync(join(project.repositoryPath, 'result.txt'), 'Later work');
    commit('Later work');
    const latest = git('rev-parse', 'HEAD');
    writeFileSync(join(project.repositoryPath, 'local.txt'), 'Local untracked work');

    const chat = await service.start({ purpose: 'chat', task: 'Repeat the photo site' });
    const { taskId, turnId, runId } = store.queuedRun(chat.runId!)!.accepted;
    const tool = workspaceChatTools({
      tasks: store,
      currentMessage: 'Repeat the photo site',
      taskId,
      turnId,
      runId,
      vision: true,
      status: () => ({ mode: 'text', imageTools: false, agentsAllowed: true }),
      createProject: (request) => service.createProject(request),
      cancel: (request) => service.cancel(request),
      repeat: (request) => service.repeatTask(request, taskId, runId),
    }).find((entry) => entry.name === 'repeat_task')!;
    const execute = tool.execute as (
      args: { taskId: string; newProjectName?: string },
      api: never,
      context: never
    ) => Promise<unknown>;
    const args = { taskId: sourceId, newProjectName: 'Photo site copy' };
    const result = await execute(args, {} as never, {} as never);
    expect(await execute(args, {} as never, {} as never)).toEqual(result);
    const [created] = store.chatTranscript(taskId).items.flatMap((item) => item.taskCards ?? []);
    const copy = store.getTask(created!.id).task;
    expect(copy.projectId).not.toBe(project.id);
    expect(store.getProject(copy.projectId).name).toBe('Photo site copy');
    expect(store.queuedRun(copy.latestRun.id)).toMatchObject({
      accepted: { baseRevision: baseline, inputRevision: baseline },
      input: { task: 'Build from TASK.md and the supplied design.', durationMinutes: 30 },
    });
    expect(store.getTaskInputImages(copy.id).map(({ label, data }) => ({ label, data }))).toEqual([
      { label: 'Original design', data: png },
    ]);
    expect(store.taskInputFiles(copy.id, copy.latestRun.id)).toEqual([
      { name: 'notes.txt', data: Uint8Array.from(Buffer.from('Original notes')) },
    ]);
    const checkout = await createWorkspaceSnapshot({
      repository: store.getProject(copy.projectId).repositoryPath,
      stateRoot: config.stateRoot,
      runId: '0123456789abcdef0123456789abcdef',
      revision: baseline,
    });
    expect(readFileSync(join(checkout.path, 'reference.png'))).toEqual(png);
    expect(readFileSync(join(checkout.path, 'TASK.md'), 'utf8')).toBe(
      'Use the tracked reference image.'
    );
    expect(existsSync(join(checkout.path, 'result.txt'))).toBe(false);
    expect(existsSync(join(checkout.path, 'local.txt'))).toBe(false);
    expect(git('rev-parse', 'HEAD')).toBe(latest);

    await execute({ taskId: sourceId }, {} as never, {} as never);
    const inPlace = store
      .chatTranscript(taskId)
      .items.flatMap((item) => item.taskCards ?? [])
      .find(({ id }) => id !== copy.id)!;
    const inPlaceTask = store.getTask(inPlace.id).task;
    expect(inPlaceTask.projectId).toBe(project.id);
    expect(store.queuedRun(inPlaceTask.latestRun.id)?.accepted.baseRevision).toBe(baseline);
    await expect(execute({ taskId }, {} as never, {} as never)).rejects.toThrow(
      'Original coding task not found'
    );
  });
});

it('Bildstudio blocks real runner task admission, follow-ups and automatic dispatch; text removes image tools', async () => {
  const { service, project, health } = fixture(true);
  await service.engineMode('studio');
  expect(await service.engineMode()).toMatchObject({
    mode: 'studio',
    agentsAllowed: false,
    imageTools: false,
  });
  await expect(service.start({ task: 'not allowed', projectId: project.id })).rejects.toThrow(
    'disabled'
  );
  await service.resumeDurableWork();
  expect(health).not.toHaveBeenCalled();
  await service.engineMode('hybrid');
  expect(await service.engineMode()).toMatchObject({ mode: 'hybrid', imageTools: true });
  await service.start({ task: 'allowed but queued', projectId: project.id });
  await service.engineMode('text');
  expect(await service.engineMode()).toMatchObject({
    mode: 'text',
    imageTools: false,
    agentsAllowed: true,
  });
});

it.each([true, false])(
  'reports image capabilities separately from text recipes (enabled: %s)',
  async (enabled) => {
    const { store, service } = fixture(enabled);
    const taskId = randomUUID(),
      runId = randomUUID();
    const status = workspaceChatTools({
      tasks: store,
      taskId,
      runId,
      turnId: randomUUID(),
      vision: true,
      currentMessage: 'Which image model is available?',
      status: () => ({
        mode: enabled ? 'hybrid' : 'text',
        agentsAllowed: true,
        imageTools: enabled,
        model: QWEN4_XE_SERVE,
        models: [QWEN4_XE_SERVE],
      }),
      createProject: (request) => service.createProject(request),
      cancel: (request) => service.cancel(request),
      repeat: (request) => service.repeatTask(request, taskId, runId),
    }).find((entry) => entry.name === 'workspace_status')!;
    const response = (await status.execute({}, {} as never, {} as never)) as {
      output: { text: string }[];
    };
    expect(JSON.parse(response.output[0]!.text)).toEqual({
      mode: enabled ? 'hybrid' : 'text',
      agentsAllowed: true,
      imageTools: enabled,
      textModel: QWEN4_XE_SERVE,
      textModels: [QWEN4_XE_SERVE],
      imageGeneration: enabled
        ? {
            tool: 'generate_image',
            engine: 'XE Imagen',
            model: 'Ideogram 4.6 Dev',
            layout: true,
            boundingBoxes: true,
            styling: true,
          }
        : null,
    });
  }
);
