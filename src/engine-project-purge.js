// The traces a deleted project leaves inside the engine's own store.
//
// Deleting a project removes its chats through the engine's API, and that part
// works: measured 16 Nov, the session rows and every message are gone. Three
// things outlived it, and all three were recovered by hand afterwards:
//
//   - the engine's project row, which remembers the folder's path;
//   - the shell output files under data/opencode/shell/<project id>, which held
//     the tool output itself (an ASCII drawing, in that test);
//   - the project's own `.project\scratch`, which travelled to the Recycle Bin.
//
// This module removes the first two; the caller removes the third before the
// folder is recycled. The engine keeps its store open while it runs, so the removal
// uses a busy timeout and a write transaction.
//
// A project row is also the owner of sessions: `session_v2.project_id` deletes
// through ON DELETE CASCADE. Older engines store every project's chat under one
// shared `global` project row, whose worktree names just one folder. Removing a
// row picked only by its folder path therefore deleted every other project's chat
// too (measured 18 Dec: four projects, one project deleted, all four histories
// cascaded away). We never remove `global`, and only remove another project row
// after proving inside the write transaction that it owns no sessions.

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

/** The engine's way of writing a directory: forward slashes, no trailing one. */
export function engineDir(dir) {
  return String(dir || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
}

/**
 * The engine's own project rows for a folder.
 *
 * More than one row can name the same folder, including the shared `global`
 * row, so callers must not assume a folder has at most one owner.
 */
function projectIdsForDir(db, dir) {
  const wanted = engineDir(dir).toLowerCase();
  if (!wanted) return [];
  return db
    .prepare("select id from project where replace(lower(worktree), '\\', '/') = ?")
    .all(wanted)
    .map((row) => String(row.id || ''))
    .filter(Boolean);
}

/**
 * A folder-specific engine project id, or '' when it has none.
 *
 * `worktree` is stored with forward slashes and the operator's casing, so the
 * comparison is done on a normalised form in SQL. The shared `global` row is
 * never returned: it is not a folder's own project and may own live chats from
 * other projects.
 */
export function projectIdForDir(db, dir) {
  return projectIdsForDir(db, dir).find((id) => id !== 'global') || '';
}

/** Whether the engine store carries the table whose rows a project delete cascades. */
function hasSessionTable(db) {
  return Boolean(
    db.prepare("select 1 from sqlite_master where type = 'table' and name = 'session_v2'").get(),
  );
}

/** How many live session rows depend on a project row. */
function sessionsForProject(db, id) {
  return Number(db.prepare('select count(*) n from session_v2 where project_id = ?').get(id)?.n || 0);
}

/**
 * The instruction blobs a live session can still ask for.
 *
 * `instruction_state` maps each watched key to the blob hash in that session's
 * instruction set; `instruction_entry` holds the text and its SHA-256 is the blob's
 * hash. Either is a live reference, whatever the blob's text says. Returns null when
 * this store lacks either table (or a state row cannot be read): without proof of what
 * is referenced, the caller leaves every blob alone.
 */
function liveInstructionHashes(db) {
  const table = (name) => Boolean(
    db.prepare("select 1 from sqlite_master where type = 'table' and name = ?").get(name),
  );
  const hasState = table('instruction_state');
  const hasEntry = table('instruction_entry');
  if (!hasState || !hasEntry) return null;
  const live = new Set();
  for (const row of db.prepare('select initial_values, current_values from instruction_state').all()) {
    for (const raw of [row.initial_values, row.current_values]) {
      let values;
      try {
        values = JSON.parse(raw);
      } catch {
        // An unreadable reference map cannot prove which blobs are still in use.
        return null;
      }
      for (const hash of Object.values(values || {})) {
        if (typeof hash === 'string' && hash) live.add(hash);
      }
    }
  }
  for (const row of db.prepare('select value from instruction_entry where value is not null').all()) {
    if (typeof row.value === 'string') {
      live.add(createHash('sha256').update(row.value).digest('hex'));
    }
  }
  return live;
}

/**
 * Forget a project inside the engine's store: its worktrees, its project row and
 * the shell output written for it.
 *
 * `dataDir` is the engine's data home (the folder holding `opencode/opencode.db`).
 * Returns what was removed so a caller can log it and a test can prove it.
 * Anything missing is normal, not an error: a project the engine never saw.
 */
export async function purgeProjectTraces({ dataDir, dir, log = null } = {}) {
  const result = { projectId: '', projectRows: 0, worktreeRows: 0, shells: 0, briefs: 0 };
  if (!dataDir || !dir) return result;

  const store = path.join(dataDir, 'opencode');
  const dbFile = path.join(store, 'opencode.db');
  let shellIds = [];
  if (fs.existsSync(dbFile)) {
    let db = null;
    try {
      const { DatabaseSync } = await import('node:sqlite');
      db = new DatabaseSync(dbFile);
      db.exec('pragma busy_timeout = 5000');
      const ids = projectIdsForDir(db, dir);
      if (ids.includes('global')) {
        log?.warn?.(
          "kept the engine's shared global project row in place so every chat stored under it survives",
        );
      }
      if (ids.length) {
        const sessionsKnown = hasSessionTable(db);
        if (!sessionsKnown && ids.some((id) => id !== 'global')) {
          log?.warn?.('could not check which engine project rows still own sessions; leaving them in place');
        }
        db.exec('begin immediate');
        try {
          if (sessionsKnown) {
            for (const id of ids) {
              if (id === 'global') continue;
              const sessions = sessionsForProject(db, id);
              if (sessions > 0) {
                log?.warn?.(
                  `kept engine project row ${id}: it still owns ${sessions} conversation${sessions === 1 ? '' : 's'}`,
                );
                continue;
              }
              const worktrees = db.prepare('delete from worktree where project_id = ?').run(id);
              result.worktreeRows += Number(worktrees?.changes || 0);
              // Belt and braces: the guard is part of the delete, inside the same
              // write transaction that made the session count trustworthy.
              const projects = db
                .prepare(
                  "delete from project where id = ? and id <> 'global' " +
                    'and not exists (select 1 from session_v2 where project_id = project.id)',
                )
                .run(id);
              if (Number(projects?.changes || 0) !== 1) {
                throw new Error(`refusing to forget engine project row ${id}: it still owns conversations`);
              }
              result.projectRows += 1;
              shellIds.push(id);
              if (!result.projectId) result.projectId = id;
            }
          }
          // The engine also keeps a `global` worktree row per directory it has seen — a
          // list of every folder ever opened, which outlives the project (measured
          // 16 Nov: 90 of 97 rows pointed at folders that no longer exist). The path is
          // content of its own, so it goes by directory as well as by id. Worktree rows
          // do not own sessions, so this does not cascade into any chat.
          const byDir = db
            .prepare("delete from worktree where replace(lower(directory), '\\', '/') = ?")
            .run(engineDir(dir).toLowerCase());
          result.worktreeRows += Number(byDir?.changes || 0);
          db.exec('commit');
        } catch (err) {
          try {
            db.exec('rollback');
          } catch {
            // The failed statement may already have ended the transaction.
          }
          throw err;
        }
      }
      // The brief handed to a session is stored twice: once as the session's entry and
      // once as a content-addressed blob. The entry goes with the session; the blob has
      // no owner and outlived a delete on 16 Nov, still naming the folder. Blobs are
      // JSON, so their backslashes are escaped (once, twice, depending on the writer),
      // which rules out a LIKE on the path: candidates are found by the folder's name,
      // then compared on a flattened form.
      //
      // A blob is an orphan only if no session still references it. Another project's
      // own instructions can name the deleted folder, and removing that blob broke the
      // live session's compaction ("Instruction blob not found", 14 Dec).
      const base = path.basename(String(dir));
      if (base) {
        const folder = String(dir).replace(/\\+/g, '\\').replace(/\\/g, '/').toLowerCase();
        // Match the whole folder, not a prefix: deleting `delegate-local` must not
        // take the blobs of a live `delegate-local2` or `delegate-local-oldmodel`.
        // The character after the path has to be a separator, a quote or whitespace.
        const atPath = new RegExp(`${folder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[/"'\\s])`);
        const rows = db
          .prepare('select hash, value from instruction_blob where value like ?')
          .all(`%${base}%`);
        const live = liveInstructionHashes(db);
        const drop = db.prepare('delete from instruction_blob where hash = ?');
        if (live) {
          for (const row of rows) {
            if (live.has(row.hash)) continue;
            const flat = String(row.value).replace(/\\+/g, '\\').replace(/\\/g, '/').toLowerCase();
            if (atPath.test(flat)) {
              drop.run(row.hash);
              result.briefs += 1;
            }
          }
        } else {
          log?.warn?.('could not check which instruction blobs are still in use; leaving them');
        }
      }
    } catch (err) {
      log?.warn?.(`could not remove the deleted project's row from the engine store: ${err.message}`);
    } finally {
      try {
        db?.close();
      } catch {
        // A close that fails leaves the file to the engine's own next start.
      }
    }
  }

  for (const id of shellIds) {
    // The tool output lives per project id, and is plain files on disk.
    const shells = path.join(store, 'shell', id);
    try {
      if (fs.existsSync(shells)) {
        const files = fs.readdirSync(shells).length;
        fs.rmSync(shells, { recursive: true, force: true });
        result.shells += files;
      }
    } catch (err) {
      log?.warn?.(`could not remove the deleted project's shell output: ${err.message}`);
    }
  }
  return result;
}
