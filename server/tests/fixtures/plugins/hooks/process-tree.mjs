import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const generation = Number(process.argv[2] ?? 0);
writeFileSync(join(process.env.WORKBENCH_PLUGIN_DATA, 'pid-' + generation), String(process.pid));
if (generation < 2) {
  spawn(process.execPath, [process.argv[1], String(generation + 1)], {
    shell: false, windowsHide: true, stdio: 'ignore'
  });
}
setInterval(() => {}, 100);
