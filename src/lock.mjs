// Lock file eksklusif anti dua proses bot jalan bersamaan.
//
// Kenapa ini kritis: dua tick bersamaan bisa mengalokasikan nomor tag
// yang sama atau mengirim order dobel. Lock dibuat dengan flag 'wx'
// (gagal kalau file sudah ada) sehingga perebutan lock diputuskan
// filesystem, bukan race di kode kita.
//
// Aturan ambil alih: lock milik pid yang masih hidup tidak pernah
// dicuri, seberapa tua pun mtime-nya (proses bisa saja sedang menunggu
// helper lambat). Lock milik pid mati langsung diambil alih. Lock yang
// isinya tidak bisa dibaca diperlakukan hati-hati: hanya diambil alih
// kalau umurnya sudah lewat ambang basi.

import { open, readFile, stat, unlink } from 'node:fs/promises';

export class LockError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'LockError';
    if (options.cause !== undefined) this.cause = options.cause;
    if (options.holderPid !== undefined) this.holderPid = options.holderPid;
  }
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM berarti proses ada tapi milik user lain: tetap hidup.
    return err?.code === 'EPERM';
  }
}

async function readHolder(lockPath) {
  try {
    const text = await readFile(lockPath, 'utf8');
    const parsed = JSON.parse(text);
    return {
      pid: Number.isInteger(parsed?.pid) ? parsed.pid : null,
      acquiredAt: typeof parsed?.acquiredAt === 'string' ? parsed.acquiredAt : null,
      raw: text,
    };
  } catch {
    return null;
  }
}

async function tryCreate(lockPath) {
  const handle = await open(lockPath, 'wx');
  try {
    await handle.writeFile(JSON.stringify({
      pid: process.pid,
      acquiredAt: new Date().toISOString(),
    }));
  } finally {
    await handle.close();
  }
}

// Ambil lock atau lempar LockError. Mengembalikan fungsi release yang
// idempotent dan hanya menghapus lock kalau isinya masih milik kita
// (pid sama), supaya release terlambat tidak menghapus lock penerus.
export async function acquireLock(lockPath, { staleMs = 30 * 60_000, now = Date.now } = {}) {
  try {
    await tryCreate(lockPath);
    return makeRelease(lockPath);
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
  }

  const holder = await readHolder(lockPath);
  if (holder?.pid && isPidAlive(holder.pid)) {
    throw new LockError(
      `bot lain masih jalan (pid ${holder.pid}, lock ${lockPath}); tick ini dilewati`,
      { holderPid: holder.pid },
    );
  }
  if (!holder?.pid) {
    // Isi lock rusak: jangan langsung rebut, bisa jadi proses lain baru
    // saja membuat file dan belum selesai menulis pid-nya.
    const info = await stat(lockPath).catch(() => null);
    const ageMs = info ? now() - info.mtimeMs : Infinity;
    if (ageMs < staleMs) {
      throw new LockError(
        `lock ${lockPath} ada tapi pid tidak terbaca dan umurnya baru ${Math.round(ageMs / 1000)}dtk; `
        + 'menolak merebut, coba tick berikut',
      );
    }
  }

  // Pemilik mati / lock basi: hapus lalu coba buat lagi. Kalau proses
  // lain menyalip di antara unlink dan create, 'wx' yang memutuskan
  // dan kita kalah dengan bersih.
  await unlink(lockPath).catch(() => {});
  try {
    await tryCreate(lockPath);
  } catch (err) {
    if (err?.code === 'EEXIST') {
      const winner = await readHolder(lockPath);
      throw new LockError(
        `lock ${lockPath} direbut proses lain (pid ${winner?.pid ?? '?'})`,
        { holderPid: winner?.pid ?? undefined },
      );
    }
    throw err;
  }
  return makeRelease(lockPath);
}

function makeRelease(lockPath) {
  let released = false;
  return async function releaseLock() {
    if (released) return;
    released = true;
    const holder = await readHolder(lockPath);
    if (holder?.pid === process.pid) {
      await unlink(lockPath).catch(() => {});
    }
  };
}

// Jalankan fn di bawah lock; lock selalu dilepas walau fn melempar.
export async function withLock(lockPath, fn, options) {
  const release = await acquireLock(lockPath, options);
  try {
    return await fn();
  } finally {
    await release();
  }
}
