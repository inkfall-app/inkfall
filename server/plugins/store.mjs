import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { McpInputError, McpStore } from '../mcp/store.mjs';
import { compileBundledMcp, bundledMcpPreview } from './mcp.mjs';
import { findPluginProfileConflict, setPluginProfiles } from '../profiles.mjs';
import { PluginError, renderTemplate } from './manifest.mjs';
import { normalizePath, readPackage, readUpload, readZipUpload, writePackage } from './package.mjs';
import { panelContentType } from './panels.mjs';
import { hookInput, HOOK_STAGE_MS, HOOK_TIMEOUT_MS, runHook } from './hooks.mjs';

const STAGE_TTL_MS = 30 * 60 * 1000;
const SCHEMA = `
CREATE TABLE IF NOT EXISTS plugins (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  version      TEXT NOT NULL,
  fingerprint  TEXT NOT NULL,
  enabled      INTEGER NOT NULL DEFAULT 0,
  installed_at INTEGER NOT NULL,
  source       TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS plugin_hook_settings (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  enabled   INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS plugin_hook_trust (
  id     TEXT PRIMARY KEY,
  digest TEXT NOT NULL
);
`;

function ensureDirectory(path) {
  mkdirSync(path, { recursive: true });
  checkDirectory(path);
}

function checkDirectory(path) {
  if (!lstatSync(path).isDirectory()) throw new Error('Invalid plugin directory');
}

function remove(path) {
  rmSync(path, { recursive: true, force: true });
}

function cleanup(path) {
  try {
    remove(path);
  } catch (error) {
    console.warn(`插件目录清理失败（下次启动重试）：${error.code ?? error.name}`);
  }
}

function waitUntil(pending, deadline) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), Math.max(0, Math.ceil(deadline - performance.now())));
    const done = () => {
      clearTimeout(timer);
      resolve(true);
    };
    void pending.then(done, done);
  });
}

export class PluginStore {
  #packages = new Map();
  #stages = new Map();
  #shutdowns = new Map();
  #hookPermits = new Map();
  #removingData = new Set();
  #panelWatchers = new Set();

  constructor(db, { dataDir, profiles, mcpManager, logToolCall, startHookProcess }) {
    this.db = db;
    this.mcpManager = mcpManager;
    this.mcpStore = mcpManager?.store ?? new McpStore(db, { dataDir });
    this.profiles = profiles;
    this.logToolCall = logToolCall;
    this.startHookProcess = startHookProcess;
    this.generic = profiles.find(({ id }) => id === 'generic');
    const root = resolve(dataDir, 'plugins');
    this.staging = join(root, 'staging');
    this.packages = join(root, 'packages');
    this.data = join(root, 'data');
    for (const directory of [root, this.staging, this.packages]) ensureDirectory(directory);
    db.exec(SCHEMA);
    this.sql = {
      all: db.prepare('SELECT * FROM plugins ORDER BY installed_at, id'),
      get: db.prepare('SELECT * FROM plugins WHERE id = ?'),
      install: db.prepare(`INSERT INTO plugins (id, name, version, fingerprint, enabled, installed_at, source)
        VALUES (?, ?, ?, ?, 0, ?, ?)
        ON CONFLICT(id) DO UPDATE SET name = excluded.name, version = excluded.version,
          fingerprint = excluded.fingerprint, enabled = 0, installed_at = excluded.installed_at,
          source = excluded.source`),
      enable: db.prepare('UPDATE plugins SET enabled = ? WHERE id = ?'),
      delete: db.prepare('DELETE FROM plugins WHERE id = ?'),
      hooksEnabled: db.prepare('SELECT enabled FROM plugin_hook_settings WHERE singleton = 1'),
      setHooksEnabled: db.prepare('INSERT OR REPLACE INTO plugin_hook_settings VALUES (1, ?)'),
      hookTrust: db.prepare('SELECT digest FROM plugin_hook_trust WHERE id = ?'),
      trustHook: db.prepare('INSERT OR REPLACE INTO plugin_hook_trust VALUES (?, ?)'),
      clearHookTrust: db.prepare('DELETE FROM plugin_hook_trust WHERE id = ?'),
      hookCandidates: db.prepare(`SELECT plugins.* FROM plugins JOIN plugin_hook_trust USING (id)
        WHERE enabled = 1 ORDER BY plugins.rowid`)
    };
    this.#recover();
  }

  #recover() {
    const rows = new Map(this.sql.all.all().map((row) => [row.id, row]));
    if (lstatSync(this.data, { throwIfNoEntry: false })?.isDirectory()) {
      for (const name of readdirSync(this.data)) {
        if (!rows.has(name)) cleanup(join(this.data, name));
      }
    }
    for (const name of readdirSync(this.staging)) cleanup(join(this.staging, name));
    for (const entry of readdirSync(this.packages, { withFileTypes: true })) {
      const directory = join(this.packages, entry.name);
      const row = rows.get(entry.name);
      if (!row || !entry.isDirectory()) {
        cleanup(directory);
        continue;
      }
      for (const name of readdirSync(directory)) {
        if (name !== row.fingerprint) cleanup(join(directory, name));
      }
      try {
        this.#remember(this.#readInstalled(row));
      } catch { /* 缺失或损坏的包在下面停用。 */ }
    }
    for (const { id, enabled } of rows.values()) {
      if (!enabled) continue;
      const pkg = this.#packages.get(id);
      if (!pkg || findPluginProfileConflict(this.profiles, id, pkg.profiles)) {
        this.#lock(id);
      } else {
        setPluginProfiles(this.profiles, id, pkg.profiles);
      }
    }
  }

  #readInstalled({ id, fingerprint }) {
    const directory = join(this.packages, id);
    checkDirectory(directory);
    const pkg = readPackage(join(directory, fingerprint), this.generic);
    if (pkg.fingerprint !== fingerprint || pkg.manifest.id !== id) {
      throw new Error('Plugin fingerprint mismatch');
    }
    return pkg;
  }

  #prepareMcp(pkg) {
    const { manifest: { id }, fingerprint, files } = pkg;
    const directory = join(this.packages, id, fingerprint);
    try {
      const specs = pkg.mcp.map((spec) => compileBundledMcp(id, spec, directory));
      return { specs, previews: specs.map((spec) => bundledMcpPreview(spec, directory, files)) };
    } catch (error) {
      if (!(error instanceof McpInputError)) throw error;
      throw new PluginError('pluginMcpInvalid', 400, { field: 'mcpServers', reason: error.message });
    }
  }

  #remember(pkg, mcp = this.#prepareMcp(pkg)) {
    const { manifest, templates, profiles, digest, fingerprint, files } = pkg;
    const panelFiles = new Map();
    if (manifest.panels.length) {
      for (const [path, data] of files) {
        if (panelContentType(path)) {
          panelFiles.set(path, { size: data.length, hash: createHash('sha256').update(data).digest('hex') });
        }
      }
    }
    this.#packages.set(manifest.id, { manifest, templates, profiles, digest, fingerprint, panelFiles, mcp: mcp.previews });
  }

  #transaction(run) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const ids = run();
      this.db.exec('COMMIT');
      return ids;
    } catch (error) {
      this.db.exec('ROLLBACK');
      if (error instanceof McpInputError && error.statusCode === 409) {
        throw new PluginError('pluginMcpConflict', 409, { reason: error.message });
      }
      throw error;
    }
  }

  #revoke(id, ids) {
    this.#revokeHooks(id);
    if (ids.length && this.mcpManager) {
      this.#trackShutdown(id, this.mcpManager.revokePluginServers(ids));
    }
    this.mcpStore.cleanPluginOAuth();
  }

  #trackShutdown(id, stopping) {
    const pending = Promise.all([this.#shutdowns.get(id), stopping]);
    this.#shutdowns.set(id, pending);
    const done = () => {
      if (this.#shutdowns.get(id) === pending) this.#shutdowns.delete(id);
    };
    void pending.then(done, done);
  }

  #revokeHooks(id) {
    this.#hookPermits.get(id)?.abort();
    this.#hookPermits.delete(id);
  }

  waitForShutdown(id) {
    return this.#shutdowns.get(id);
  }

  #lock(id) {
    const ids = this.#transaction(() => {
      this.sql.enable.run(0, id);
      this.sql.clearHookTrust.run(id);
      return this.mcpStore.lockPlugin(id);
    });
    this.#publishPanels();
    this.#revoke(id, ids);
    setPluginProfiles(this.profiles, id);
  }

  #describe(row) {
    const pkg = this.#packages.get(row.id);
    const manifest = pkg?.manifest;
    return {
      id: row.id, name: row.name, version: row.version, fingerprint: row.fingerprint,
      description: manifest?.description ?? '',
      enabled: Boolean(row.enabled), installedAt: row.installed_at, source: row.source,
      commands: manifest?.commands ?? [], profiles: manifest?.profiles ?? [], themes: manifest?.themes ?? [],
      hooks: manifest?.hooks ?? [],
      panels: manifest?.panels ?? [],
      hooksTrusted: Boolean(row.enabled && pkg && this.sql.hookTrust.get(row.id)?.digest === pkg.digest),
      mcpServers: this.#packages.get(row.id)?.mcp ?? []
    };
  }

  list() {
    return this.sql.all.all().map((row) => this.#describe(row));
  }

  #panelFingerprints() {
    return Object.fromEntries(this.sql.all.all()
      .filter(({ id, enabled }) => enabled && this.#packages.get(id)?.manifest.panels.length)
      .map(({ id, fingerprint }) => [id, fingerprint]));
  }

  watchPanels(listener) {
    listener(this.#panelFingerprints());
    this.#panelWatchers.add(listener);
    return () => this.#panelWatchers.delete(listener);
  }

  #publishPanels() {
    if (!this.#panelWatchers.size) return;
    const fingerprints = this.#panelFingerprints();
    for (const listener of this.#panelWatchers) listener(fingerprints);
  }

  hooksEnabled() {
    return this.sql.hooksEnabled.get()?.enabled === 1;
  }

  setHooksEnabled(enabled) {
    this.sql.setHooksEnabled.run(Number(enabled));
    if (!enabled) this.stopHooks();
  }

  stopHooks() {
    for (const id of this.#hookPermits.keys()) this.#revokeHooks(id);
    return Promise.allSettled(this.#shutdowns.values());
  }

  setHookTrust(id, trusted, fingerprint) {
    const row = this.#requirePlugin(id);
    if (trusted) {
      if (!row.enabled || row.fingerprint !== fingerprint || !this.#packages.get(id)?.manifest.hooks.length) {
        throw new PluginError('pluginHookTrust', 409);
      }
      try {
        const installed = this.#readInstalled(row);
        if (installed.digest !== this.#packages.get(id).digest) throw new Error('Plugin digest mismatch');
        this.sql.trustHook.run(id, installed.digest);
      } catch {
        this.sql.clearHookTrust.run(id);
        this.#revokeHooks(id);
        throw new PluginError('pluginPackageChanged', 409);
      }
    } else {
      this.sql.clearHookTrust.run(id);
      this.#revokeHooks(id);
    }
    return this.#describe(row);
  }

  #hookCandidates(event) {
    if (!this.hooksEnabled()) return [];
    return this.sql.hookCandidates.all().flatMap((row) => {
      const pkg = this.#packages.get(row.id);
      if (!pkg || this.sql.hookTrust.get(row.id)?.digest !== pkg.digest) return [];
      const hooks = pkg.manifest.hooks.filter((hook) => hook.event === event);
      return hooks.length ? [{ row, digest: pkg.digest, hooks }] : [];
    });
  }

  hasHooks(event) {
    return this.#hookCandidates(event).length > 0;
  }

  async runMessageHooks(event, text, { signal, sessionId }) {
    if (!text.trim() || signal.aborted) return [];
    const stageDeadline = performance.now() + HOOK_STAGE_MS;
    const candidates = this.#hookCandidates(event);
    if (!candidates.length) return [];
    const input = hookInput(event, text);
    const results = [];
    let stopping;
    for (const { row, digest, hooks, permit } of candidates.map((candidate) => {
      const { id } = candidate.row;
      if (!this.#hookPermits.has(id)) this.#hookPermits.set(id, new AbortController());
      return { ...candidate, permit: this.#hookPermits.get(id).signal };
    })) {
      const { id, name, fingerprint } = row;
      const active = AbortSignal.any([signal, permit]);
      const directory = join(this.packages, id, fingerprint);
      const dataDirectory = join(this.data, id);
      for (const hook of hooks) {
        const started = performance.now();
        if (active.aborted || started >= stageDeadline) break;
        let outcome = { status: 'packageChanged' };
        try {
          if (this.#readInstalled(row).digest !== digest) throw new Error('Plugin digest mismatch');
        } catch {
          this.sql.clearHookTrust.run(id);
          this.#revokeHooks(id);
        }
        if (!active.aborted) {
          try {
            ensureDirectory(this.data);
            ensureDirectory(dataDirectory);
            outcome = await runHook({
              id, directory, dataDirectory, hook, input, signal: active,
              deadline: Math.min(started + HOOK_TIMEOUT_MS, stageDeadline),
              onShutdown: (pending) => {
                stopping = pending;
                this.#trackShutdown(id, pending);
              },
              startProcess: this.startHookProcess
            });
          } catch {
            outcome = { status: 'spawnError' };
          }
        }
        const { status } = outcome;
        try {
          this.logToolCall?.({
            kind: 'hook', name: hook.id, args: { pluginId: id, event }, result: status, sessionId,
            isError: status !== 'ok' && status !== 'empty', elapsedMs: Math.round(performance.now() - started)
          });
        } catch {
          console.warn('Plugin hook log could not be written');
        }
        if (status === 'ok' && !active.aborted) {
          results.push({ pluginId: id, pluginName: name, hookId: hook.id, text: outcome.text, signal: active });
        }
        if (stopping && !signal.aborted) {
          if (!(await waitUntil(stopping, stageDeadline))) return results.filter((item) => !item.signal.aborted);
          stopping = undefined;
        }
      }
    }
    return results.filter((item) => !item.signal.aborted);
  }

  commands() {
    return this.list().filter(({ enabled }) => enabled).flatMap(({ id, name, fingerprint, commands }) =>
      commands.map((command) => ({
        ...command, pluginId: id, pluginName: name, fingerprint, command: `/${id}:${command.id}`
      }))
    );
  }

  stage(body) {
    return this.#stage(readUpload(body, this.generic), '本地目录');
  }

  stageZip(body) {
    return this.#stage(readZipUpload(body, this.generic), '本地 ZIP');
  }

  #stage(pkg, source) {
    const { files, manifest, fingerprint, digest } = pkg;
    const { previews } = this.#prepareMcp(pkg);
    const previous = this.sql.get.get(manifest.id);
    const stageId = randomBytes(16).toString('hex');
    const directory = join(this.staging, stageId);
    mkdirSync(directory);
    try {
      writePackage(directory, files);
      // 同时检查文件系统实际保存的路径（例如 Windows 短文件名别名）。
      if (readPackage(directory, this.generic).digest !== digest) throw new PluginError('pluginStageChanged', 400);
    } catch (error) {
      cleanup(directory);
      if (['EEXIST', 'EISDIR', 'ENOTDIR', 'ENAMETOOLONG'].includes(error.code)) {
        throw new PluginError('pluginFileConflict', 400, { value: error.path?.slice(directory.length + 1) ?? '' });
      }
      throw error;
    }
    const timer = setTimeout(() => this.#discardStage(stageId, true), STAGE_TTL_MS).unref();
    this.#stages.set(stageId, {
      directory, digest, source, pluginId: manifest.id, previousFingerprint: previous?.fingerprint,
      expiresAt: Date.now() + STAGE_TTL_MS, timer
    });
    return { stageId, ...manifest, mcpServers: previews, fingerprint, isUpdate: Boolean(previous), oldVersion: previous?.version ?? null };
  }

  #discardStage(stageId, bestEffort = false) {
    const stage = this.#stages.get(stageId);
    if (!stage) return;
    if (bestEffort) cleanup(stage.directory);
    else remove(stage.directory);
    clearTimeout(stage.timer);
    this.#stages.delete(stageId);
  }

  cancel(stageId) {
    this.#discardStage(stageId);
  }

  install(stageId) {
    const stage = this.#stages.get(stageId);
    if (!stage || stage.expiresAt <= Date.now()) {
      this.#discardStage(stageId, true);
      throw new PluginError('pluginStageMissing', 404);
    }
    const previous = this.sql.get.get(stage.pluginId);
    if (previous?.fingerprint !== stage.previousFingerprint) {
      this.#discardStage(stageId, true);
      throw new PluginError('pluginStageChanged', 409);
    }
    let pkg;
    try {
      pkg = readPackage(stage.directory, this.generic);
      if (pkg.digest !== stage.digest) throw new Error('Plugin fingerprint mismatch');
    } catch {
      this.#discardStage(stageId, true);
      throw new PluginError('pluginStageChanged', 409);
    }
    const { manifest: { id, name, version }, fingerprint } = pkg;
    if (this.#removingData.has(id)) throw new PluginError('pluginHookCleanup', 409);
    if (!previous && lstatSync(this.data, { throwIfNoEntry: false })) {
      checkDirectory(this.data);
      try {
        remove(join(this.data, id));
      } catch {
        throw new PluginError('pluginHookCleanup', 409);
      }
    }
    const mcp = this.#prepareMcp(pkg);
    const parent = join(this.packages, id);
    const target = join(parent, fingerprint);
    ensureDirectory(parent);
    let reused = false;
    if (previous?.fingerprint === fingerprint) {
      let installed;
      try {
        installed = this.#readInstalled(previous);
      } catch {
        // 同指纹重装也可修复缺失或损坏的副本。
        this.#lock(id);
        this.#packages.delete(id);
      }
      if (installed && installed.digest !== pkg.digest) {
        this.#discardStage(stageId, true);
        throw new PluginError('pluginStageChanged', 409);
      }
      reused = Boolean(installed);
    }
    if (!reused) {
      // 目的地没有数据库引用，可能来自上次未提交的安装或清理失败。
      remove(target);
      renameSync(stage.directory, target);
    }
    let ids;
    try {
      ids = this.#transaction(() => {
        this.sql.install.run(id, name, version, fingerprint, Date.now(), stage.source);
        this.sql.clearHookTrust.run(id);
        if (!previous) return [];
        if (previous.fingerprint === fingerprint) return this.mcpStore.lockPlugin(id);
        return this.mcpStore.configurePlugin(pkg.manifest, mcp.specs, { locked: true });
      });
    } catch (error) {
      if (!reused) renameSync(target, stage.directory);
      throw error;
    }
    this.#revoke(id, ids);
    setPluginProfiles(this.profiles, id);
    this.#remember(pkg, mcp);
    this.#publishPanels();
    this.#discardStage(stageId, true);
    if (previous && previous.fingerprint !== fingerprint) {
      const path = join(parent, previous.fingerprint);
      const stopping = this.waitForShutdown(id);
      if (stopping) void stopping.then(() => {
        if (this.sql.get.get(id)?.fingerprint !== previous.fingerprint) cleanup(path);
      });
      else cleanup(path);
    }
    return this.#describe(this.sql.get.get(id));
  }

  #requirePlugin(id) {
    const row = this.sql.get.get(id);
    if (!row) throw new PluginError('pluginMissing', 404);
    return row;
  }

  setEnabled(id, enabled) {
    const row = this.#requirePlugin(id);
    if (!enabled) {
      this.#lock(id);
      return this.#describe({ ...row, enabled: false });
    }
    let pkg;
    let mcp;
    try {
      pkg = this.#readInstalled(row);
      mcp = this.#prepareMcp(pkg);
    } catch {
      this.#lock(id);
      this.#packages.delete(id);
      throw new PluginError('pluginPackageChanged', 409);
    }
    const conflict = findPluginProfileConflict(this.profiles, id, pkg.profiles);
    if (conflict) throw new PluginError('pluginProfileConflict', 409, conflict);
    if (!row.enabled) {
      const ids = this.#transaction(() => {
        this.sql.enable.run(1, id);
        return this.mcpStore.configurePlugin(pkg.manifest, mcp.specs, { locked: false });
      });
      this.#revoke(id, ids);
    }
    this.#remember(pkg, mcp);
    setPluginProfiles(this.profiles, id, pkg.profiles);
    this.#publishPanels();
    return this.#describe({ ...row, enabled: true });
  }

  uninstall(id) {
    this.#requirePlugin(id);
    // 先撤销插件贡献。中断时留下的目录会在下次启动按孤儿包清理。
    const ids = this.#transaction(() => {
      this.sql.delete.run(id);
      this.sql.clearHookTrust.run(id);
      return this.mcpStore.deletePlugin(id);
    });
    this.#publishPanels();
    this.#revoke(id, ids);
    setPluginProfiles(this.profiles, id);
    this.#packages.delete(id);
    const path = join(this.packages, id);
    const dataPath = join(this.data, id);
    const clearData = () => {
      if (lstatSync(this.data, { throwIfNoEntry: false })?.isDirectory()) cleanup(dataPath);
    };
    const stopping = this.waitForShutdown(id);
    if (stopping) {
      if (lstatSync(this.data, { throwIfNoEntry: false })?.isDirectory() &&
          lstatSync(dataPath, { throwIfNoEntry: false })) this.#removingData.add(id);
      this.#trackShutdown(id, stopping.then(() => {
        if (!this.sql.get.get(id)) {
          cleanup(path);
          clearData();
        }
      }).finally(() => this.#removingData.delete(id)));
    } else {
      cleanup(path);
      clearData();
    }
  }

  render(id, commandId, args) {
    const row = this.sql.get.get(id);
    const pkg = this.#packages.get(id);
    const command = row?.enabled && pkg?.manifest.commands.find(({ id }) => id === commandId);
    if (!command) throw new PluginError('pluginUnavailable', 404);
    return renderTemplate(pkg.templates.get(commandId), command.arguments, args);
  }

  panelFile(id, path, fingerprint) {
    path = normalizePath(path, 'panel');
    const row = this.sql.get.get(id);
    const pkg = this.#packages.get(id);
    const expected = row?.enabled && row.fingerprint === pkg?.fingerprint &&
      (fingerprint === undefined || row.fingerprint === fingerprint) && pkg.panelFiles.get(path);
    if (!expected) throw new PluginError('pluginPanelUnavailable', 404);

    try {
      let directory = this.packages;
      checkDirectory(directory);
      const parts = path.split('/');
      const file = parts.pop();
      for (const part of [id, row.fingerprint, ...parts]) {
        directory = join(directory, part);
        checkDirectory(directory);
      }
      const target = join(directory, file);
      const stat = lstatSync(target);
      if (stat.isFile() && stat.size === expected.size) {
        const data = readFileSync(target);
        if (createHash('sha256').update(data).digest('hex') === expected.hash) return data;
      }
    } catch {
      // The installed asset or its directory is no longer available.
    }
    throw new PluginError('pluginPanelUnavailable', 404);
  }
}
