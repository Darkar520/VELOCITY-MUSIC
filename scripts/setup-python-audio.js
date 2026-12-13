import { spawnSync } from 'node:child_process';

const program = process.env.VELOCITY_PYTHON || (process.platform === 'win32' ? 'py' : 'python3');
const args = program === 'py' ? ['-3.11'] : [];
const result = spawnSync(program, [...args, '-m', 'pip', 'install', '--no-compile',
  '--upgrade', '--target', 'bin/velocity-python', '-r', 'scripts/audio-requirements.txt'],
{stdio:'inherit', windowsHide:true});
if (result.error) console.error('Python no disponible. Configura VELOCITY_PYTHON.');
process.exitCode = result.status ?? 1;
