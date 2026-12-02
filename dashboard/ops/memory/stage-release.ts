import { fileURLToPath } from 'node:url';
import { copyMemoryRuntime } from './runtime.js';

const [source, target] = process.argv.slice(2);
if (!source || !target) throw new Error('Expected the installed memory runtime and staging paths.');
const projectDir = fileURLToPath(new URL('../..', import.meta.url));
copyMemoryRuntime(projectDir, source, target);
process.stdout.write('Staged the verified SQLite and Memory runtime.\n');
