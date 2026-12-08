import { Connection, RemoteExecutionEnv } from '@earendil-works/pi-env';
import {
  buildWorkspaceUtilityArguments,
  DEFAULT_SANDBOX_LIMITS,
  stopSandboxedJob,
} from '@observatory/runner';
import type { RunnerConfig } from '../runner/config.js';
import type { AgentProject } from '@observatory/contracts';
import { join } from 'node:path';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { agentRunDeadline, secondsUntil } from './working-hours.js';

export function createDurableEnvironment(
  config: RunnerConfig,
  project: AgentProject,
  workspace: string,
  sandboxRunId: string,
  npmToken?: string,
  sandboxEndsAt = agentRunDeadline(new Date()).sandboxEndsAt,
  readOnly = false,
  inputFilesPath?: string
) {
  const options = {
    runId: sandboxRunId,
    workspacePath: workspace,
    runtimeRoot: config.supportRoot,
    runtimeExecutable: 'durable-env-entry.js',
    readOnly,
    inputFilesPath,
    ...(!readOnly && config.browserRuntimeRoot
      ? { browserRuntimeRoot: config.browserRuntimeRoot }
      : {}),
    ...(!readOnly && config.desktopEnabled ? { desktopEnabled: true } : {}),
    ...(!readOnly && project.dependencyPath
      ? {
          dependencyRoot: join(project.repositoryPath, project.dependencyPath),
          dependencyTarget: project.dependencyPath,
        }
      : {}),
    ...(npmToken ? { npm: { socketRoot: config.inferenceSocketRoot, token: npmToken } } : {}),
    limits: {
      ...DEFAULT_SANDBOX_LIMITS,
      tasksMax: !readOnly && (config.browserRuntimeRoot || config.desktopEnabled) ? 512 : 128,
      runtimeSeconds: secondsUntil(sandboxEndsAt),
    },
  };
  const connection = new Connection({
    command: ['/usr/bin/systemd-run', ...buildWorkspaceUtilityArguments(options)],
  });
  const env = new RemoteExecutionEnv({
    connection,
    id: 'b70:' + workspace,
    cwd: project.workdir === '.' ? '/workspace' : '/workspace/' + project.workdir,
  });
  return {
    env,
    async close() {
      connection.close();
      await stopSandboxedJob(sandboxRunId).catch(() => undefined);
      if (inputFilesPath !== undefined) await rm(inputFilesPath, { recursive: true, force: true });
    },
  };
}

export async function prepareDurableInputFiles(
  root: string,
  files: ReadonlyArray<{ name: string; data: Uint8Array }>
): Promise<string[]> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const paths: string[] = [];
  try {
    for (const [index, file] of files.entries()) {
      // Filenames have already been validated as single path components at admission.
      const name = `${index + 1}-${file.name}`;
      await writeFile(join(root, name), file.data, { mode: 0o600 });
      paths.push(`/task-inputs/${name}`);
    }
    return paths;
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}
