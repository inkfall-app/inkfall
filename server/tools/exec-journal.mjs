import { closeSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ToolError } from './files.mjs';

const MIB = 1024 * 1024;
export const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export class ExecJournal {
  constructor(dataDir, { roundBytes = 16 * MIB, workspaceBytes = 128 * MIB } = {}) {
    const file = join(dataDir, 'exec-snapshots.sqlite');
    closeSync(openSync(file, 'a', 0o600));
    this.db = new DatabaseSync(file);
    this.roundBytes = roundBytes;
    this.workspaceBytes = workspaceBytes;
    this.deleted = new Set(); // 已删除的会话：还在收尾的回合再写记录也不留
    try {
      this.db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = DELETE;
      PRAGMA locking_mode = EXCLUSIVE;
      PRAGMA synchronous = EXTRA;
      PRAGMA secure_delete = ON;
      BEGIN EXCLUSIVE;
      CREATE TABLE IF NOT EXISTS exec_rounds (
        id TEXT PRIMARY KEY, session TEXT NOT NULL, root TEXT NOT NULL, workspace TEXT NOT NULL,
        policy INTEGER NOT NULL, expires INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS exec_rounds_workspace ON exec_rounds(workspace);
      CREATE TABLE IF NOT EXISTS exec_files (
        turn TEXT NOT NULL REFERENCES exec_rounds(id) ON DELETE CASCADE, path TEXT NOT NULL,
        dirs TEXT NOT NULL, original BLOB, originalHash TEXT, originalMode INTEGER,
        last TEXT, state TEXT NOT NULL DEFAULT 'untouched', pending TEXT,
        PRIMARY KEY (turn, path)
      );
      CREATE TABLE IF NOT EXISTS exec_operations (
        id TEXT PRIMARY KEY, turn TEXT NOT NULL, path TEXT NOT NULL, action TEXT NOT NULL,
        before TEXT NOT NULL, after TEXT NOT NULL, status TEXT NOT NULL,
        FOREIGN KEY (turn) REFERENCES exec_rounds(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS exec_operations_turn ON exec_operations(turn);
      CREATE TABLE IF NOT EXISTS exec_directories (
        turn TEXT NOT NULL REFERENCES exec_rounds(id) ON DELETE CASCADE, path TEXT NOT NULL,
        parents TEXT NOT NULL, identity TEXT, state TEXT NOT NULL,
        PRIMARY KEY (turn, path)
      );
      COMMIT;
      `);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  transaction(work) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  begin(binding, target, current, pending) {
    this.transaction(() => {
      const { turn } = binding;
      const workspace = this.ensureRound(binding, target.root);
      const entry = this.entry(turn, target.rel);
      if (!entry) {
        const bytes = current.bytes?.length ?? 0;
        const used = this.db.prepare(`SELECT
          COALESCE(SUM(CASE WHEN f.turn = ? THEN length(f.original) ELSE 0 END), 0) AS round,
          COALESCE(SUM(length(f.original)), 0) AS workspace
          FROM exec_files f JOIN exec_rounds r ON r.id = f.turn WHERE r.workspace = ?`).get(turn, workspace);
        if (used.round + bytes > this.roundBytes) throw new ToolError('本轮快照超过 16 MiB 限额');
        if (used.workspace + bytes > this.workspaceBytes) throw new ToolError('工作区快照超过 128 MiB 限额');
        this.db.prepare(`INSERT INTO exec_files (turn, path, dirs, original, originalHash, originalMode)
          VALUES (?, ?, ?, ?, ?, ?)`).run(turn, target.rel, JSON.stringify(target.dirs),
          current.bytes, current.state?.hash ?? null, current.mode);
      }
      this.db.prepare('UPDATE exec_files SET pending = ? WHERE turn = ? AND path = ?')
        .run(JSON.stringify(pending), turn, target.rel);
      this.db.prepare(`INSERT INTO exec_operations VALUES (?, ?, ?, ?, ?, ?, 'pending')`)
        .run(pending.id, turn, target.rel, pending.action, JSON.stringify(pending.before), JSON.stringify(pending.after));
    });
  }

  /**
   * 记录一次不经工作台写入的改动（信任模式下本机命令改的文件），供「撤销本轮」使用。
   * original 是命令运行前的版本（{ bytes, state, mode }，原本不存在为 null），last 是现在的状态。
   * 本轮已有该文件的记录时只更新 last；记录的 last 和运行前的状态对不上就标为冲突。
   */
  recordExternal(binding, target, original, last) {
    if (this.deleted.has(binding.session)) return 'written'; // 对话已删，不用再留备份
    return this.transaction(() => {
      const { turn } = binding;
      const workspace = this.ensureRound(binding, target.root);
      const entry = this.entry(turn, target.rel);
      if (entry) {
        if (entry.pending) throw new ToolError('有尚未核对的写入记录');
        const matches = entry.dirs === JSON.stringify(target.dirs) && entry.last === JSON.stringify(original?.state ?? null);
        this.db.prepare('UPDATE exec_files SET last = ?, state = ? WHERE turn = ? AND path = ?')
          .run(JSON.stringify(last), matches ? 'written' : 'conflict', turn, target.rel);
        return matches ? 'written' : 'conflict';
      }
      const bytes = original?.bytes?.length ?? 0;
      const used = this.db.prepare(`SELECT
        COALESCE(SUM(CASE WHEN f.turn = ? THEN length(f.original) ELSE 0 END), 0) AS round,
        COALESCE(SUM(length(f.original)), 0) AS workspace
        FROM exec_files f JOIN exec_rounds r ON r.id = f.turn WHERE r.workspace = ?`).get(turn, workspace);
      if (used.round + bytes > this.roundBytes) throw new ToolError('本轮快照超过 16 MiB 限额');
      if (used.workspace + bytes > this.workspaceBytes) throw new ToolError('工作区快照超过 128 MiB 限额');
      this.db.prepare(`INSERT INTO exec_files (turn, path, dirs, original, originalHash, originalMode, last, state)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'written')`).run(turn, target.rel, JSON.stringify(target.dirs),
        original?.bytes ?? null, original?.state?.hash ?? null, original?.mode ?? null, JSON.stringify(last));
      return 'written';
    });
  }

  /** 记录本机命令新建的目录（撤销时目录已空才删）。 */
  recordExternalDirectory(binding, target, parents, identity) {
    if (this.deleted.has(binding.session)) return;
    this.transaction(() => {
      this.ensureRound(binding, target.root);
      this.db.prepare("INSERT OR IGNORE INTO exec_directories VALUES (?, ?, ?, ?, 'created')")
        .run(binding.turn, target.rel, JSON.stringify(parents), identity);
    });
  }

  ensureRound({ turn, session, policy }, root) {
    const workspace = process.platform === 'win32' ? root.toUpperCase() : root;
    const round = this.round(turn);
    if (round && (round.session !== session || round.root !== root || round.policy !== policy)) {
      throw new ToolError('本轮绑定的会话、工作区或策略已变化');
    }
    if (!round) {
      this.db.prepare('INSERT INTO exec_rounds VALUES (?, ?, ?, ?, ?, ?)').run(
        turn, session, root, workspace, policy, this.deleted.has(session) ? 0 : Date.now() + RETENTION_MS);
    }
    return workspace;
  }

  beginDirectory(binding, target) {
    this.transaction(() => {
      this.ensureRound(binding, target.root);
      this.db.prepare("INSERT INTO exec_directories VALUES (?, ?, ?, NULL, 'creating')")
        .run(binding.turn, target.rel, JSON.stringify(target.dirs));
    });
  }

  finishDirectory(turn, path, state, identity) {
    if (state === 'untouched') {
      this.db.prepare('DELETE FROM exec_directories WHERE turn = ? AND path = ?').run(turn, path);
    } else {
      this.db.prepare('UPDATE exec_directories SET state = ?, identity = ? WHERE turn = ? AND path = ?')
        .run(state, identity, turn, path);
    }
  }

  directories(turn) {
    return this.db.prepare(`SELECT path, parents, identity, state FROM exec_directories
      WHERE turn = ? ORDER BY length(path) DESC, path`).all(turn);
  }

  pendingDirectories() {
    return this.db.prepare(`SELECT d.*, r.root, r.policy FROM exec_directories d JOIN exec_rounds r ON r.id = d.turn
      WHERE d.state IN ('creating', 'removing')`).all();
  }

  seal(turn, path, pending) {
    this.transaction(() => {
      this.db.prepare('UPDATE exec_files SET pending = ? WHERE turn = ? AND path = ?')
        .run(JSON.stringify(pending), turn, path);
      this.db.prepare('UPDATE exec_operations SET after = ? WHERE id = ?')
        .run(JSON.stringify(pending.after), pending.id);
    });
  }

  finish(turn, path, pending, result) {
    this.transaction(() => {
      if (result === 'committed') {
        this.db.prepare('UPDATE exec_files SET last = ?, state = ?, pending = NULL WHERE turn = ? AND path = ?')
          .run(JSON.stringify(pending.after), pending.action === 'write' ? 'written' : 'undone', turn, path);
      } else if (result === 'conflict') {
        this.db.prepare("UPDATE exec_files SET state = 'conflict', pending = NULL WHERE turn = ? AND path = ?").run(turn, path);
      } else {
        this.db.prepare('UPDATE exec_files SET pending = NULL WHERE turn = ? AND path = ?').run(turn, path);
        this.db.prepare("DELETE FROM exec_files WHERE turn = ? AND path = ? AND state = 'untouched'").run(turn, path);
      }
      this.db.prepare('UPDATE exec_operations SET status = ? WHERE id = ?').run(result, pending.id);
    });
    if (this.deleted.size) this.sweep(0); // 对话已删的，写完就清，不占别人的额度；别的到期了也先不动，可能正在撤销
  }

  round(turn) {
    return this.db.prepare('SELECT * FROM exec_rounds WHERE id = ?').get(turn);
  }

  entry(turn, path) {
    return this.db.prepare('SELECT dirs, last, state, pending FROM exec_files WHERE turn = ? AND path = ?').get(turn, path);
  }

  entries(turn) {
    return this.db.prepare(`SELECT path, dirs, originalHash, originalMode, last, state, pending
      FROM exec_files WHERE turn = ? ORDER BY path`).all(turn);
  }

  original(turn, path) {
    const { original } = this.db.prepare('SELECT original FROM exec_files WHERE turn = ? AND path = ?').get(turn, path);
    return original === null ? null : Buffer.from(original);
  }

  pending() {
    return this.db.prepare(`SELECT r.id AS turn, r.root, r.policy, f.path, f.dirs, f.pending
      FROM exec_files f JOIN exec_rounds r ON r.id = f.turn WHERE f.pending IS NOT NULL`).all();
  }

  /** 清掉过期的。写到一半的先留着，核对完再清。 */
  sweep(now = Date.now()) {
    this.db.prepare(`DELETE FROM exec_rounds WHERE expires <= ?
      AND NOT EXISTS (SELECT 1 FROM exec_files f WHERE f.turn = exec_rounds.id AND f.pending IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM exec_directories d WHERE d.turn = exec_rounds.id AND d.state IN ('creating', 'removing'))`).run(now);
  }

  turns(session) {
    return this.db.prepare('SELECT id FROM exec_rounds WHERE session = ?').all(session).map(({ id }) => id);
  }

  /** 会话删除：撤销用的文件备份一起删，不再留 7 天。一次提交，条数多也不卡。 */
  forgetTurns(turns) {
    if (!turns.length) return;
    this.transaction(() => {
      const expire = this.db.prepare('UPDATE exec_rounds SET expires = 0 WHERE id = ?');
      for (const turn of turns) expire.run(turn);
      this.sweep(0);
    });
  }

  /** 留着记录的会话 */
  sessions() {
    return this.db.prepare('SELECT DISTINCT session FROM exec_rounds').all().map(({ session }) => session);
  }

  close() {
    this.db.close();
  }
}
