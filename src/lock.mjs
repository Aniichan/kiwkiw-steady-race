// Lock file anti dua proses bot bersamaan (cron 15 mnt + loop manual dsb).
// Acquire eksklusif (wx). Holder yang pid-nya MASIH HIDUP tidak pernah
// dicuri hanya karena mtime tua (QC-16) — tick sehat terburuk bisa lama
// (429 backoff ter-cap + helper timeout). Lock pid mati boleh diambil alih
// seketika (restart VM tidak menunggu stale). Lock tanpa pid terbaca:
// aturan mtime basi > staleMs seperti semula. Holder menyentuh mtime
// berkala via touch() selama loop panjang.

import {
  closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync,
  unlinkSync, utimesSync, writeSync,
} from 'node:fs';
import { dirname } from 'node:path';

export class LockHeldError extends Error {}

/** true bila pid ada (EPERM = ada tapi bukan milik kita), false bila mati. */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

export function acquireLock(lockFile, { staleMs = 20 * 60_000, nowMs = Date.now() } = {}) {
  mkdirSync(dirname(lockFile), { recursive: true });
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(lockFile, 'wx');
      writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date(nowMs).toISOString() }));
      closeSync(fd);
      let released = false;
      const mine = () => {
        try {
          return JSON.parse(readFileSync(lockFile, 'utf8')).pid === process.pid;
        } catch { return false; }
      };
      return {
        lockFile,
        /** Heartbeat: segarkan mtime selama tick/loop panjang. */
        touch() {
          if (released || !mine()) return;
          try {
            const now = new Date();
            utimesSync(lockFile, now, now);
          } catch { /* lock hilang — bukan milik kita lagi */ }
        },
        release() {
          if (released) return;
          released = true;
          try {
            if (mine()) unlinkSync(lockFile);
          } catch { /* lock sudah hilang/diganti — bukan milik kita lagi */ }
        },
      };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      let ageMs = Infinity;
      let holder = 'tidak dikenal';
      let holderPid = null;
      try {
        ageMs = nowMs - statSync(lockFile).mtimeMs;
        holder = readFileSync(lockFile, 'utf8').slice(0, 120);
        const parsed = JSON.parse(holder);
        if (Number.isInteger(parsed?.pid)) holderPid = parsed.pid;
      } catch { /* lock hilang/rusak di tengah cek — nilai dari mtime */ }

      if (holderPid !== null && pidAlive(holderPid)) {
        throw new LockHeldError(
          `Bot lain sedang jalan (lock ${lockFile}, pid ${holderPid} masih hidup, ` +
          `umur ${Math.round(ageMs / 1000)}dtk) — tick ini dilewati, lock tidak dicuri.`,
        );
      }
      const holderDead = holderPid !== null && !pidAlive(holderPid);
      if (!holderDead && ageMs <= staleMs) {
        throw new LockHeldError(
          `Bot lain sedang jalan (lock ${lockFile}, umur ${Math.round(ageMs / 1000)}dtk, isi ${holder}) — tick ini dilewati.`,
        );
      }
      // Pid mati / lock basi tanpa pid: proses lama mati tanpa release.
      try { unlinkSync(lockFile); } catch { /* balapan dengan proses lain */ }
    }
  }
  throw new LockHeldError(`Gagal ambil lock ${lockFile} setelah lock basi dibersihkan`);
}

export function lockExists(lockFile) {
  return existsSync(lockFile);
}
