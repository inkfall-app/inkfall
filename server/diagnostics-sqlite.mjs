import { openSync, readSync, closeSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { parentPort, workerData } from 'node:worker_threads';

const path = workerData;
const before = statSync(path, { bigint: true });
const header = Buffer.alloc(20);
const fd = openSync(path, 'r');
try {
  readSync(fd, header, 0, header.length, 0);
} finally {
  closeSync(fd);
}

// Even a normal read-only WAL connection can update the -shm read marks.
// Immutable mode checks the main file without opening or creating sidecars.
const walMode = header[18] === 2 && header[19] === 2;
const target = walMode ? `${pathToFileURL(path).href}?immutable=1` : path;
const db = new DatabaseSync(target, { readOnly: true });
let ok = false;
try {
  const rows = db.prepare('PRAGMA quick_check(1)').all();
  ok = rows.length === 1 && rows[0].quick_check === 'ok';
} catch {
  // A checkpoint racing the immutable reader can cause a transient read error.
} finally {
  db.close();
}
const after = statSync(path, { bigint: true });
const changed = ['ino', 'size', 'mtimeNs', 'ctimeNs'].some((field) => before[field] !== after[field]);
parentPort.postMessage(changed ? 'changed' : ok ? 'ok' : 'failed');
