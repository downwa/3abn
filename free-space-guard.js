/**
 * Free-space guard for the 3ABN recorder.
 *
 * Why: recordings under RECORD_BASE (~/0Radio/3abn) only ever grew, bounded
 * solely by the >1-year legacy purge and per-program duplicate cleanup.
 * That is fine on radiotower (hundreds of GB free) but fatal on a small
 * machine (e.g. a Chromebook with ~8 GB free total): the disk fills and
 * recording stops. This guard keeps a minimum amount of free space on the
 * RECORD_BASE filesystem by deleting the oldest recordings when space runs
 * low.
 *
 * Behaviour:
 * - Checked periodically and immediately before each recording starts
 *   (wiring lives in threeabn-recorder.js). When free space is plentiful
 *   the check is a single statfs() call: no directory scan, no deletions,
 *   no log output.
 * - Trigger: free space drops below THREEABN_MIN_FREE_GB (default 1.5 GiB).
 * - Recovery: delete eligible recordings until free space is projected to
 *   reach THREEABN_TARGET_FREE_GB (default 2.5 GiB). The gap between the
 *   two thresholds is hysteresis so the guard does not run on every check.
 *   On radiotower these defaults never trigger until the disk is nearly
 *   full; on the Chromebook they reserve 1.5-2.5 GiB for the OS/player
 *   while letting recordings use the rest.
 * - Deletion order: oldest first by mtime, except that older duplicates
 *   of a program code are deleted before the newest (or only) copy of any
 *   program code, so program coverage is preserved as long as possible.
 * - NEVER deleted: today's files (by YYYY/MM/DD directory or by mtime),
 *   upcoming/future-dated files, *.tmp files (in-progress recordings),
 *   offset.json, anything that is not a .mp3 recording, symlinks, and any
 *   path the caller explicitly protects (current/upcoming recording).
 * - Every deletion is logged with its size and the projected free space;
 *   a summary logs free space before/after.
 *
 * Environment configuration (all optional):
 *   THREEABN_MIN_FREE_GB                trigger threshold, GiB (default 1.5;
 *                                       0 disables the guard entirely)
 *   THREEABN_TARGET_FREE_GB             recovery target, GiB (default 2.5;
 *                                       clamped to at least the trigger)
 *   THREEABN_FREE_CHECK_INTERVAL_MINUTES periodic check interval (default 15;
 *                                       0 disables the periodic check, the
 *                                       pre-recording check still runs)
 *   THREEABN_FREE_GUARD_DRY_RUN         1/true: log what would be deleted
 *                                       without deleting anything
 */

import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';

const fsp = fs.promises;
const GiB = 1024 * 1024 * 1024;

export const FREE_SPACE_DEFAULTS = {
  minFreeGB: 1.5,
  targetFreeGB: 2.5,
  intervalMinutes: 15,
};

function parseNonNegativeNumber(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return n;
}

/**
 * Read guard configuration from the environment. Invalid values fall back
 * to the defaults rather than disabling the guard by accident; the one
 * deliberate off switch is THREEABN_MIN_FREE_GB=0.
 */
export function freeSpaceConfigFromEnv(env = process.env) {
  const minFreeGB = parseNonNegativeNumber(
    env.THREEABN_MIN_FREE_GB, FREE_SPACE_DEFAULTS.minFreeGB);
  let targetFreeGB = parseNonNegativeNumber(
    env.THREEABN_TARGET_FREE_GB, FREE_SPACE_DEFAULTS.targetFreeGB);
  if (targetFreeGB === 0 && minFreeGB > 0) {
    targetFreeGB = FREE_SPACE_DEFAULTS.targetFreeGB;
  }
  // Recovery target below the trigger would re-trigger immediately.
  if (targetFreeGB < minFreeGB) targetFreeGB = minFreeGB;

  const intervalMinutes = parseNonNegativeNumber(
    env.THREEABN_FREE_CHECK_INTERVAL_MINUTES,
    FREE_SPACE_DEFAULTS.intervalMinutes);

  const dryRunRaw = String(env.THREEABN_FREE_GUARD_DRY_RUN || '').toLowerCase();
  const dryRun = dryRunRaw === '1' || dryRunRaw === 'true' || dryRunRaw === 'yes';

  return {
    minFreeBytes: Math.round(minFreeGB * GiB),
    targetFreeBytes: Math.round(targetFreeGB * GiB),
    intervalMinutes,
    dryRun,
  };
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return 'unknown';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let value = bytes;
  let unit = 0;
  while (Math.abs(value) >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(unit === 0 ? 0 : 2)} ${units[unit]}`;
}

/**
 * Program code from a recording filename: HH-<code>-<duration>.mp3
 * The code itself may contain hyphens (e.g. 19-R-YSHS260404-1800.mp3
 * -> "R-YSHS260404"). Returns null when the name does not fit the pattern.
 */
export function parseProgramCode(basename) {
  const m = basename.match(/^\d{1,2}-(.+)-\d+\.mp3$/i);
  return m ? m[1] : null;
}

function formatDateLocal(d) {
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** YYYY-MM-DD from a YYYY/MM/DD path prefix, or null. */
function dateDirOf(relParts) {
  if (relParts.length >= 3 &&
      /^\d{4}$/.test(relParts[0]) &&
      /^\d{2}$/.test(relParts[1]) &&
      /^\d{2}$/.test(relParts[2])) {
    return `${relParts[0]}-${relParts[1]}-${relParts[2]}`;
  }
  return null;
}

/**
 * Free bytes available to an unprivileged user on the filesystem holding
 * `dir` (statvfs bavail, matching `df` "Avail"). Uses fs.statfs when the
 * Node version provides it (radiotower's Node 18.19 does), else parses
 * `df -kP`. If `dir` does not exist yet, walks up to the nearest existing
 * ancestor so a fresh install still gets a reading for the right volume.
 */
export async function getFreeBytes(dir) {
  let current = path.resolve(dir);
  for (;;) {
    try {
      if (typeof fsp.statfs === 'function') {
        const s = await fsp.statfs(current);
        return s.bavail * s.bsize;
      }
      if (typeof fs.statfsSync === 'function') {
        const s = fs.statfsSync(current);
        return s.bavail * s.bsize;
      }
      return await getFreeBytesViaDf(current);
    } catch (e) {
      const parent = path.dirname(current);
      if (e.code === 'ENOENT' && parent !== current) {
        current = parent;
        continue;
      }
      throw e;
    }
  }
}

function getFreeBytesViaDf(dir) {
  return new Promise((resolve, reject) => {
    execFile('df', ['-kP', dir], (err, stdout) => {
      if (err) return reject(err);
      const lines = stdout.trim().split('\n');
      const parts = (lines[1] || '').trim().split(/\s+/);
      const availKb = Number(parts[3]);
      if (!Number.isFinite(availKb)) {
        return reject(new Error(`Could not parse df output for ${dir}: ${stdout}`));
      }
      resolve(availKb * 1024);
    });
  });
}

/**
 * All .mp3 recording files under baseDir as {path, size, mtimeMs}.
 * Symlinks are skipped entirely (never followed, never deleted), as are
 * non-.mp3 files such as offset.json and in-progress *.tmp recordings.
 */
export async function listRecordings(baseDir) {
  const results = [];
  async function walk(dir) {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (e) {
      return; // Missing/unreadable directory: no candidates from here.
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && /\.mp3$/i.test(entry.name)) {
        try {
          const stats = await fsp.lstat(full);
          results.push({ path: full, size: stats.size, mtimeMs: stats.mtimeMs });
        } catch (e) { /* Vanished mid-scan; ignore. */ }
      }
    }
  }
  await walk(baseDir);
  return results;
}

/**
 * Pure selection logic (unit-tested): given recording files, decide which
 * may be deleted and in what order. Returns {candidates, protectedFiles};
 * each candidate gains {code, isNewestForCode}. Candidates are ordered
 * older-duplicates-first, then newest/only copies, oldest first within
 * each tier. Protected files are never candidates.
 */
export function selectDeletionCandidates(files, options = {}) {
  const baseDir = options.baseDir ? path.resolve(options.baseDir) : null;
  const now = options.now instanceof Date ? options.now
    : new Date(options.now !== undefined ? options.now : Date.now());
  const todayStr = formatDateLocal(now);
  const startOfTodayMs = new Date(
    now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const protectedPaths = new Set(
    (options.protectedPaths || []).filter(Boolean).map(p => path.resolve(p)));

  // Newest file per program code, considering protected files too: if
  // today's copy is protected, yesterday's copy is a duplicate and may go
  // before some other program's only copy.
  const newestByCode = new Map();
  const byNewest = [...files].sort((a, b) =>
    (b.mtimeMs - a.mtimeMs) || (a.path < b.path ? -1 : 1));
  for (const f of byNewest) {
    const code = parseProgramCode(path.basename(f.path));
    if (code && !newestByCode.has(code)) newestByCode.set(code, f.path);
  }

  const candidates = [];
  const protectedFiles = [];
  for (const f of files) {
    const basename = path.basename(f.path);
    const code = parseProgramCode(basename);
    const relParts = baseDir
      ? path.relative(baseDir, f.path).split(path.sep)
      : [];
    const dateDir = dateDirOf(relParts);

    let reason = null;
    if (basename.toLowerCase() === 'offset.json') reason = 'offset.json';
    else if (/\.tmp$/i.test(basename)) reason = 'in-progress (.tmp)';
    else if (!/\.mp3$/i.test(basename)) reason = 'not a recording';
    else if (protectedPaths.has(path.resolve(f.path))) reason = 'explicitly protected';
    else if (dateDir && dateDir >= todayStr) reason = 'today/upcoming date directory';
    else if (f.mtimeMs >= startOfTodayMs) reason = 'modified today';

    const entry = {
      ...f,
      code,
      isNewestForCode: code ? newestByCode.get(code) === f.path : true,
    };
    if (reason) protectedFiles.push({ ...entry, reason });
    else candidates.push(entry);
  }

  candidates.sort((a, b) => {
    const tierA = a.isNewestForCode ? 1 : 0;
    const tierB = b.isNewestForCode ? 1 : 0;
    return (tierA - tierB) ||
      (a.mtimeMs - b.mtimeMs) ||
      (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  });

  return { candidates, protectedFiles };
}

async function removeEmptyDirs(dir, baseDir, todayStr, log) {
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (e) {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      await removeEmptyDirs(path.join(dir, entry.name), baseDir, todayStr, log);
    }
  }
  if (dir === baseDir) return;
  // Never remove today's (or a future) date directory: the recorder may
  // have just created it for the recording that is about to start.
  const dateDir = dateDirOf(path.relative(baseDir, dir).split(path.sep));
  if (dateDir && dateDir >= todayStr) return;
  try {
    const remaining = await fsp.readdir(dir);
    if (remaining.length === 0) {
      await fsp.rmdir(dir);
      log(`[FreeSpace] Removed empty directory: ${dir}`);
    }
  } catch (e) { /* ignore */ }
}

// Single-flight: a periodic check and a pre-recording check must not scan
// and delete concurrently. A caller that arrives while a check is running
// waits for that check instead of starting a second one. (The in-flight
// check may not know the caller's upcoming file, but that file is in
// today's date directory and/or a .tmp, so it is protected regardless.)
let inFlight = null;

export function enforceFreeSpace(options = {}) {
  if (inFlight) {
    return inFlight.then(result => ({ ...result, coalesced: true }));
  }
  inFlight = doEnforceFreeSpace(options).finally(() => { inFlight = null; });
  return inFlight;
}

/**
 * Check free space on baseDir's filesystem and, if below the trigger,
 * delete oldest eligible recordings until the recovery target is reached.
 *
 * Options: baseDir (required), minFreeBytes, targetFreeBytes,
 * protectedPaths, dryRun, reason (for logs), log (function),
 * now (Date/ms, for tests), getFreeBytesFn (inject simulated free space,
 * for tests; when injected, recovery is judged by projection only).
 *
 * Never throws: failures are logged and returned as {error} so the
 * recorder loop can carry on. Returns a summary object.
 */
async function doEnforceFreeSpace(options) {
  const log = options.log || ((...args) => console.log(...args));
  const baseDir = options.baseDir ? path.resolve(options.baseDir) : null;
  const minFreeBytes = options.minFreeBytes !== undefined
    ? options.minFreeBytes : FREE_SPACE_DEFAULTS.minFreeGB * GiB;
  let targetFreeBytes = options.targetFreeBytes !== undefined
    ? options.targetFreeBytes : FREE_SPACE_DEFAULTS.targetFreeGB * GiB;
  if (targetFreeBytes < minFreeBytes) targetFreeBytes = minFreeBytes;
  const dryRun = !!options.dryRun;
  const reason = options.reason || 'check';
  const simulated = typeof options.getFreeBytesFn === 'function';
  const readFree = simulated ? options.getFreeBytesFn : () => getFreeBytes(baseDir);

  const summary = {
    triggered: false,
    dryRun,
    deleted: [],
    wouldDelete: [],
    freedBytes: 0,
    freeBefore: null,
    freeAfter: null,
    projectedFree: null,
    targetReached: null,
    error: null,
  };

  try {
    if (!baseDir) throw new Error('enforceFreeSpace: baseDir is required');
    if (minFreeBytes <= 0) return summary; // Guard disabled by configuration.

    const freeBefore = await readFree(baseDir);
    summary.freeBefore = freeBefore;
    summary.freeAfter = freeBefore;
    summary.projectedFree = freeBefore;

    if (freeBefore >= minFreeBytes) return summary; // Plentiful: no-op.

    summary.triggered = true;
    log(`[FreeSpace] LOW SPACE (${reason}): ${formatBytes(freeBefore)} free ` +
        `(< ${formatBytes(minFreeBytes)} trigger) on ${baseDir}; ` +
        `deleting oldest recordings to recover to ${formatBytes(targetFreeBytes)}` +
        `${dryRun ? ' [DRY RUN]' : ''}.`);

    const files = await listRecordings(baseDir);
    const { candidates, protectedFiles } = selectDeletionCandidates(files, {
      baseDir,
      now: options.now,
      protectedPaths: options.protectedPaths,
    });
    log(`[FreeSpace] ${candidates.length} eligible recording(s), ` +
        `${protectedFiles.length} protected (today/current/upcoming).`);

    // Projected free space drives stopping: freeBefore + bytes deleted.
    // In real (non-simulated) mode, once the projection reaches the
    // target we re-read the filesystem; if something else has been
    // eating space meanwhile, the baseline is corrected and deletion
    // continues. Candidates are finite, so this always terminates.
    let baseline = freeBefore;
    let idx = 0;
    while (idx < candidates.length) {
      const projected = baseline + summary.freedBytes;
      if (projected >= targetFreeBytes) {
        if (simulated || dryRun) break;
        const actual = await readFree(baseDir).catch(() => projected);
        summary.freeAfter = actual;
        if (actual >= targetFreeBytes) break;
        baseline = actual - summary.freedBytes;
        continue;
      }

      const cand = candidates[idx++];
      const rel = path.relative(baseDir, cand.path);
      const kind = cand.isNewestForCode ? 'newest/only copy' : 'older duplicate';
      if (dryRun) {
        summary.wouldDelete.push(cand.path);
        summary.freedBytes += cand.size;
        log(`[FreeSpace] [DRY RUN] Would delete (${kind}, code=${cand.code || 'unknown'}, ` +
            `mtime=${new Date(cand.mtimeMs).toISOString()}): ${rel} ` +
            `(${formatBytes(cand.size)}); projected free ` +
            `${formatBytes(baseline + summary.freedBytes)}.`);
        continue;
      }
      try {
        await fsp.unlink(cand.path);
        summary.deleted.push(cand.path);
        summary.freedBytes += cand.size;
        log(`[FreeSpace] Deleted (${kind}, code=${cand.code || 'unknown'}, ` +
            `mtime=${new Date(cand.mtimeMs).toISOString()}): ${rel} ` +
            `(${formatBytes(cand.size)}); projected free ` +
            `${formatBytes(baseline + summary.freedBytes)}.`);
      } catch (e) {
        log(`[FreeSpace] Failed to delete ${rel}: ${e.message}`);
      }
    }

    summary.projectedFree = baseline + summary.freedBytes;
    if (dryRun) {
      summary.freeAfter = freeBefore;
    } else if (!simulated) {
      summary.freeAfter = await readFree(baseDir)
        .catch(() => summary.projectedFree);
    } else {
      summary.freeAfter = summary.projectedFree;
    }
    summary.targetReached = summary.projectedFree >= targetFreeBytes;

    const count = dryRun ? summary.wouldDelete.length : summary.deleted.length;
    log(`[FreeSpace] Done (${reason}): ${dryRun ? 'would delete' : 'deleted'} ` +
        `${count} file(s), freed ${formatBytes(summary.freedBytes)}; ` +
        `free before ${formatBytes(summary.freeBefore)}, ` +
        `after ${formatBytes(summary.freeAfter)} ` +
        `(projected ${formatBytes(summary.projectedFree)}), ` +
        `target ${formatBytes(targetFreeBytes)} ` +
        `${summary.targetReached ? 'reached' : 'NOT reached'}.`);
    if (!summary.targetReached) {
      log('[FreeSpace] WARNING: still below target with no eligible ' +
          'recordings left to delete (today/current/upcoming files are ' +
          'protected). Free space manually or lower the thresholds.');
    }

    if (!dryRun && summary.deleted.length > 0) {
      const now = options.now instanceof Date ? options.now
        : new Date(options.now !== undefined ? options.now : Date.now());
      await removeEmptyDirs(baseDir, baseDir, formatDateLocal(now), log);
    }
    return summary;
  } catch (e) {
    summary.error = e.message;
    log(`[FreeSpace] Error (${reason}): ${e.message}`);
    return summary;
  }
}
