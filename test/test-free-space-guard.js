/**
 * Unit tests for ../free-space-guard.js on a scratch tree.
 * Free space is simulated via the getFreeBytesFn injection point and
 * thresholds are overridden per case, so no real disk is ever filled.
 * Run: node test/test-free-space-guard.js
 */
import fs from 'fs';
import path from 'path';
import os from 'os';
import {
  enforceFreeSpace,
  selectDeletionCandidates,
  parseProgramCode,
  freeSpaceConfigFromEnv,
  getFreeBytes,
} from '../free-space-guard.js';

const fsp = fs.promises;
const GiB = 1024 * 1024 * 1024;
const MiB = 1024 * 1024;

let passed = 0;
let failed = 0;
function assert(desc, condition) {
  if (condition) {
    console.log(`PASS: ${desc}`);
    passed++;
  } else {
    console.error(`FAIL: ${desc}`);
    failed++;
  }
}
const quietLog = () => {};
const logs = [];
const captureLog = (...args) => logs.push(args.join(' '));

function dateParts(d) {
  return [
    String(d.getFullYear()),
    String(d.getMonth() + 1).padStart(2, '0'),
    String(d.getDate()).padStart(2, '0'),
  ];
}
function daysAgo(n) {
  const d = new Date();
  d.setDate(d.getDate() - n);
  d.setHours(12, 0, 0, 0); // midday: unambiguous calendar day
  return d;
}

/** Create a sparse file of `size` bytes with mtime `when`, in its date dir. */
async function makeRecording(base, name, size, when, dirDate) {
  const dir = path.join(base, ...dateParts(dirDate || when));
  await fsp.mkdir(dir, { recursive: true });
  const file = path.join(dir, name);
  const fh = await fsp.open(file, 'w');
  await fh.write('x');
  await fh.truncate(size);
  await fh.close();
  await fsp.utimes(file, when, when);
  return file;
}

async function freshBase(label) {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), `3abn-fsg-${label}-`));
  return base;
}

async function run() {
  // --- parseProgramCode ---
  assert('code: hyphenated code parsed',
    parseProgramCode('19-R-YSHS260404-1800.mp3') === 'R-YSHS260404');
  assert('code: simple code parsed',
    parseProgramCode('07-UNK-3600.mp3') === 'UNK');
  assert('code: non-recording name -> null',
    parseProgramCode('offset.json') === null &&
    parseProgramCode('random.mp3') === null);

  // --- env config ---
  const dflt = freeSpaceConfigFromEnv({});
  assert('env: defaults 1.5/2.5 GiB, 15 min, no dry-run',
    dflt.minFreeBytes === Math.round(1.5 * GiB) &&
    dflt.targetFreeBytes === Math.round(2.5 * GiB) &&
    dflt.intervalMinutes === 15 && dflt.dryRun === false);
  const over = freeSpaceConfigFromEnv({
    THREEABN_MIN_FREE_GB: '0.5',
    THREEABN_TARGET_FREE_GB: '0.75',
    THREEABN_FREE_CHECK_INTERVAL_MINUTES: '5',
    THREEABN_FREE_GUARD_DRY_RUN: '1',
  });
  assert('env: overrides honoured',
    over.minFreeBytes === Math.round(0.5 * GiB) &&
    over.targetFreeBytes === Math.round(0.75 * GiB) &&
    over.intervalMinutes === 5 && over.dryRun === true);
  const bad = freeSpaceConfigFromEnv({
    THREEABN_MIN_FREE_GB: 'banana',
    THREEABN_TARGET_FREE_GB: '-3',
  });
  assert('env: invalid values fall back to defaults',
    bad.minFreeBytes === Math.round(1.5 * GiB) &&
    bad.targetFreeBytes === Math.round(2.5 * GiB));
  const clamped = freeSpaceConfigFromEnv({
    THREEABN_MIN_FREE_GB: '2', THREEABN_TARGET_FREE_GB: '1',
  });
  assert('env: target below trigger is clamped up to trigger',
    clamped.targetFreeBytes === clamped.minFreeBytes);

  // --- getFreeBytes on a real directory + missing-dir ancestor fallback ---
  const realBase = await freshBase('real');
  const realFree = await getFreeBytes(realBase);
  assert('statfs: real free space is a positive number',
    Number.isFinite(realFree) && realFree > 0);
  const missingFree = await getFreeBytes(path.join(realBase, 'no', 'such', 'dir'));
  assert('statfs: missing dir falls back to existing ancestor',
    Number.isFinite(missingFree) && missingFree > 0);

  // --- Case 1: plentiful space is a no-op (incl. exact trigger boundary) ---
  {
    const base = await freshBase('plentiful');
    const old = await makeRecording(base, '08-AAA-3600.mp3', 400 * MiB, daysAgo(60));
    for (const free of [10 * GiB, Math.round(1.5 * GiB)]) {
      const r = await enforceFreeSpace({
        baseDir: base, minFreeBytes: 1.5 * GiB, targetFreeBytes: 2.5 * GiB,
        getFreeBytesFn: async () => free, log: quietLog,
      });
      assert(`plentiful (free=${(free / GiB).toFixed(2)} GiB): not triggered, nothing deleted`,
        r.triggered === false && r.deleted.length === 0 && fs.existsSync(old));
    }
    // Disabled guard (min 0) never deletes even at zero free.
    const r = await enforceFreeSpace({
      baseDir: base, minFreeBytes: 0, targetFreeBytes: 2.5 * GiB,
      getFreeBytesFn: async () => 0, log: quietLog,
    });
    assert('disabled (min=0): no-op at zero free',
      r.triggered === false && fs.existsSync(old));
  }

  // --- Case 2: oldest-first, stop at headroom ---
  {
    const base = await freshBase('oldest');
    const ages = [60, 50, 40, 30, 20, 10];
    const files = [];
    for (const age of ages) {
      // Distinct program codes: every file is a sole/newest copy, so
      // ordering is purely oldest-first.
      files.push(await makeRecording(
        base, `08-CODE${age}-3600.mp3`, 400 * MiB, daysAgo(age)));
    }
    logs.length = 0;
    // Free 1.0 GiB, target 2.5 GiB: must free 1.5 GiB = 4 x 400 MiB, then stop.
    const r = await enforceFreeSpace({
      baseDir: base, minFreeBytes: 1.5 * GiB, targetFreeBytes: 2.5 * GiB,
      getFreeBytesFn: async () => 1.0 * GiB, log: captureLog,
    });
    assert('oldest-first: triggered and deleted exactly 4 of 6',
      r.triggered === true && r.deleted.length === 4);
    assert('oldest-first: deletion order is 60,50,40,30 days old',
      JSON.stringify(r.deleted) === JSON.stringify(files.slice(0, 4)));
    assert('stop-at-headroom: 20d and 10d files remain',
      fs.existsSync(files[4]) && fs.existsSync(files[5]));
    assert('stop-at-headroom: projected free >= target, targetReached',
      r.projectedFree >= 2.5 * GiB && r.targetReached === true &&
      r.freeBefore === 1.0 * GiB && r.freeAfter === r.projectedFree);
    assert('logging: every deletion logged plus before/after summary',
      logs.filter(l => l.includes('Deleted (')).length === 4 &&
      logs.some(l => l.includes('LOW SPACE')) &&
      logs.some(l => l.includes('free before') && l.includes('after')));
  }

  // --- Case 3: older duplicates deleted before sole copies ---
  {
    const base = await freshBase('dup');
    const soleOld = await makeRecording(base, '08-SOLE-3600.mp3', 400 * MiB, daysAgo(30));
    const dupOld = await makeRecording(base, '09-DUP-3600.mp3', 400 * MiB, daysAgo(20));
    const dupNew = await makeRecording(base, '09-DUP-3600.mp3', 400 * MiB, daysAgo(5));
    // Need only ~300 MiB: exactly one deletion. The 20d duplicate must go
    // before the older 30d sole copy.
    const r = await enforceFreeSpace({
      baseDir: base, minFreeBytes: 1.5 * GiB, targetFreeBytes: 1.7 * GiB,
      getFreeBytesFn: async () => 1.4 * GiB, log: quietLog,
    });
    assert('duplicates-first: the older duplicate is deleted, sole copy kept',
      r.deleted.length === 1 && r.deleted[0] === dupOld &&
      fs.existsSync(soleOld) && fs.existsSync(dupNew));
  }

  // --- Case 4: protections survive even at zero free / huge target ---
  {
    const base = await freshBase('protect');
    const eligible = await makeRecording(base, '08-OLD-3600.mp3', 100 * MiB, daysAgo(90));
    // Today's date directory, but old mtime (isolates the path rule).
    const todayFile = await makeRecording(
      base, '08-TODAY-3600.mp3', 100 * MiB, daysAgo(90), new Date());
    // Upcoming (tomorrow) date directory, old mtime.
    const tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1);
    const upcoming = await makeRecording(
      base, '08-FUTURE-3600.mp3', 100 * MiB, daysAgo(90), tomorrow);
    // Old directory, but modified today (isolates the mtime rule).
    const touchedToday = await makeRecording(
      base, '08-TOUCHED-3600.mp3', 100 * MiB, new Date(), daysAgo(90));
    // Explicitly protected (simulates the currently-recording file).
    const current = await makeRecording(base, '08-CURRENT-3600.mp3', 100 * MiB, daysAgo(90));
    // In-progress .tmp and offset.json at the base, both old.
    const tmpFile = path.join(base, ...dateParts(daysAgo(90)), '08-TMP-3600.mp3.tmp');
    await fsp.writeFile(tmpFile, 'partial');
    await fsp.utimes(tmpFile, daysAgo(90), daysAgo(90));
    const offset = path.join(base, 'offset.json');
    await fsp.writeFile(offset, '{"offset":10}');
    await fsp.utimes(offset, daysAgo(90), daysAgo(90));
    // Symlink with a recording name pointing outside the tree.
    const outside = path.join(os.tmpdir(), `3abn-fsg-outside-${process.pid}.mp3`);
    await fsp.writeFile(outside, 'keep me');
    const link = path.join(base, ...dateParts(daysAgo(90)), '08-LINK-3600.mp3');
    await fsp.symlink(outside, link);
    // Empty old date dir (should be removed) and empty dir inside today
    // (must be kept: recorder may have just created today's directory).
    const emptyOld = path.join(base, ...dateParts(daysAgo(80)));
    await fsp.mkdir(emptyOld, { recursive: true });
    const emptyToday = path.join(base, ...dateParts(new Date()), 'empty-sub');
    await fsp.mkdir(emptyToday, { recursive: true });

    logs.length = 0;
    const r = await enforceFreeSpace({
      baseDir: base, minFreeBytes: 1.5 * GiB, targetFreeBytes: 10 * GiB,
      getFreeBytesFn: async () => 0,
      protectedPaths: [current], log: captureLog,
    });
    assert('protections: only the eligible old recording is deleted',
      r.deleted.length === 1 && r.deleted[0] === eligible);
    assert('protections: today/upcoming/touched-today/current survive',
      fs.existsSync(todayFile) && fs.existsSync(upcoming) &&
      fs.existsSync(touchedToday) && fs.existsSync(current));
    assert('protections: .tmp, offset.json, symlink target survive',
      fs.existsSync(tmpFile) && fs.existsSync(offset) &&
      fs.existsSync(link) && fs.readFileSync(outside, 'utf8') === 'keep me');
    assert('protections: target honestly reported NOT reached + warning logged',
      r.targetReached === false &&
      logs.some(l => l.includes('WARNING')));
    assert('empty dirs: old empty date dir removed, today dir and base kept',
      !fs.existsSync(emptyOld) && fs.existsSync(emptyToday) && fs.existsSync(base));
    await fsp.unlink(outside).catch(() => {});
  }

  // --- Case 5: dry run deletes nothing ---
  {
    const base = await freshBase('dry');
    const old = await makeRecording(base, '08-DRY-3600.mp3', 400 * MiB, daysAgo(60));
    const r = await enforceFreeSpace({
      baseDir: base, minFreeBytes: 1.5 * GiB, targetFreeBytes: 2.5 * GiB,
      getFreeBytesFn: async () => 1.0 * GiB, dryRun: true, log: quietLog,
    });
    assert('dry-run: wouldDelete reported, file untouched, freeAfter unchanged',
      r.deleted.length === 0 && r.wouldDelete.length === 1 &&
      r.wouldDelete[0] === old && fs.existsSync(old) &&
      r.freeAfter === 1.0 * GiB);
  }

  // --- Case 6: pure selection order (duplicates tier, then oldest) ---
  {
    const now = new Date();
    const mk = (name, ageDays) => ({
      path: `/base/${name}`, size: 1,
      mtimeMs: now.getTime() - ageDays * 24 * 3600 * 1000,
    });
    const files = [
      mk('2020/01/01/08-SOLE-3600.mp3', 100),
      mk('2020/01/02/09-DUP-3600.mp3', 90),
      mk('2020/01/03/09-DUP-3600.mp3', 10), // newest DUP
      mk('2020/01/04/10-OTHER-3600.mp3', 80),
    ];
    const { candidates } = selectDeletionCandidates(files, { baseDir: '/base', now });
    const order = candidates.map(c => path.basename(path.dirname(c.path)) + '/' + path.basename(c.path));
    assert('selection: duplicate (90d) first, then sole copies oldest-first',
      JSON.stringify(order) === JSON.stringify([
        '02/09-DUP-3600.mp3', '01/08-SOLE-3600.mp3',
        '04/10-OTHER-3600.mp3', '03/09-DUP-3600.mp3',
      ]));
  }

  console.log('--------------------------------');
  console.log(`Results: ${passed} Passed, ${failed} Failed.`);
  if (failed > 0) process.exit(1);
}

run().catch(e => {
  console.error(e);
  process.exit(1);
});
