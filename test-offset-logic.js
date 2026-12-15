// Tests for the DTMF "#4" offset calibration (first-60s window).
// Mirrors the logic in threeabn-recorder.js / streamrec3abn:
//   tone = first '#4' with timestamp < 60
//   delta = -(p - 11), clamped to +/-60; newOffset = old + delta (normalized)

function calibrate(tones, oldOffset) {
    const tone = (tones || []).find(t => t.digit === '#4' && t.timestamp < 60);
    if (!tone) return null;
    const p = tone.timestamp;
    let delta = -(p - 11);
    const clamped = Math.abs(delta) > 60;
    if (clamped) delta = Math.sign(delta) * 60;
    let newOffset = oldOffset + delta;
    newOffset = ((newOffset + 1800) % 3600);
    if (newOffset < 0) newOffset += 3600;
    newOffset = Math.round((newOffset - 1800) * 10) / 10;
    return { p, delta, clamped, newOffset };
}

let pass = 0, fail = 0;
const chk = (name, cond, extra = '') => {
    console.log(`${cond ? 'PASS' : 'FAIL'} ${name} ${extra}`);
    cond ? pass++ : fail++;
};

let r = calibrate([{ digit: '#4', timestamp: 9.79 }], 24.2);
chk('p=9.79 -> 25.4', Math.abs(r.newOffset - 25.4) < 0.05, JSON.stringify(r));
r = calibrate([{ digit: '#4', timestamp: 11 }], 24.2);
chk('p=11 unchanged', r.newOffset === 24.2, JSON.stringify(r));
r = calibrate([{ digit: '#4', timestamp: 59 }], 24.2);
chk('p=59 delta -48', Math.abs(r.delta + 48) < 0.01, JSON.stringify(r));
r = calibrate([{ digit: '#4', timestamp: 61 }], 24.2);
chk('p=61 ignored', r === null);
r = calibrate([{ digit: '#4', timestamp: 3595 }], 24.2);
chk('tone near end ignored', r === null);
r = calibrate([{ digit: '#4', timestamp: 30 }, { digit: '#4', timestamp: 10 }], 24.2);
chk('first in-window tone wins', r.p === 30, JSON.stringify(r));
r = calibrate([{ digit: '#', timestamp: 10 }], 24.2);
chk('non-#4 ignored', r === null);

console.log(`RESULT pass=${pass} fail=${fail}`);
process.exit(fail ? 1 : 0);
