// Windows libuv requires placeholders for some missing variables. Clear them
// and the Electron startup flag before Node evaluates any package code, including ESM dependencies.
const allowed = new Set(['SYSTEMROOT', 'TEMP', 'TMP', 'WORKBENCH_PLUGIN_ID', 'WORKBENCH_PLUGIN_DATA']);
for (const name of Object.keys(process.env)) {
  if (!allowed.has(name.toUpperCase())) delete process.env[name];
}
