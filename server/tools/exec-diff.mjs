// A single linear-time hunk with three lines of context. Keep line endings in the
// diff, including the marker for a missing final newline.
const lines = (bytes) => bytes?.toString('utf8').match(/[^\n]*\n|[^\n]+$/g) ?? [];
const range = (start, count) => `${count === 0 ? start : start + 1}${count === 1 ? '' : `,${count}`}`;

export function fileDiff(path, before, after) {
  const old = lines(before);
  const next = lines(after);
  let prefix = 0;
  let suffix = 0;
  while (prefix < old.length && prefix < next.length && old[prefix] === next[prefix]) prefix++;
  while (suffix < old.length - prefix && suffix < next.length - prefix &&
    old[old.length - suffix - 1] === next[next.length - suffix - 1]) suffix++;
  const removed = old.length - prefix - suffix;
  const added = next.length - prefix - suffix;
  const label = before === null ? '/dev/null' : `a/${path}`;
  const output = [`--- ${label}\n+++ b/${path}\n`];
  if (added || removed) {
    const start = Math.max(0, prefix - 3);
    const tail = Math.min(3, suffix);
    const context = prefix - start + tail;
    output.push(`@@ -${range(start, removed + context)} +${range(start, added + context)} @@\n`);
    const append = (source, from, to, marker) => {
      for (let i = from; i < to; i++) {
        const line = source[i];
        output.push(marker, line);
        if (!line.endsWith('\n')) output.push('\n\\ No newline at end of file\n');
      }
    };
    append(old, start, prefix, ' ');
    append(old, prefix, prefix + removed, '-');
    append(next, prefix, prefix + added, '+');
    append(next, prefix + added, prefix + added + tail, ' ');
  }
  return { diff: output.join(''), added, removed };
}
