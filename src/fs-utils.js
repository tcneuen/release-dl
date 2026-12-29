import fs from "node:fs/promises";
import path from "node:path";

const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function pathExists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export async function renameWithRetry(src, dst, { retries = 4, baseDelayMs = 150 } = {}) {
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      await fs.rename(src, dst);
      return;
    } catch (err) {
      if (!RETRYABLE_RENAME_CODES.has(err.code) || attempt === retries) {
        throw err;
      }
      await sleep(baseDelayMs * Math.pow(2, attempt));
    }
  }
}

export async function atomicSwapDir(
  stagedDir,
  targetDir,
  backupDir,
  { renameFn = renameWithRetry } = {}
) {
  await fs.mkdir(path.dirname(targetDir), { recursive: true });
  await fs.mkdir(path.dirname(backupDir), { recursive: true });
  await fs.rm(backupDir, { recursive: true, force: true });

  const hadExisting = await pathExists(targetDir);
  if (hadExisting) {
    await renameFn(targetDir, backupDir);
  }

  try {
    await renameFn(stagedDir, targetDir);
  } catch (swapErr) {
    if (hadExisting) {
      try {
        await renameFn(backupDir, targetDir);
      } catch (rollbackErr) {
        throw new Error(
          `Failed to move staged directory into place (${swapErr.message}) AND rollback failed (${rollbackErr.message}). Backup remains at "${backupDir}".`
        );
      }
    }
    throw swapErr;
  }

  if (hadExisting) {
    await fs.rm(backupDir, { recursive: true, force: true });
  }
}

export async function ensureExecutableIfPosix(filePath, platform = process.platform) {
  if (platform === "win32") {
    return;
  }
  const base = path.basename(filePath);
  const isAppImage = base.toLowerCase().endsWith(".appimage");
  const isExtensionless = path.extname(base) === "";
  if (isAppImage || isExtensionless) {
    await fs.chmod(filePath, 0o755);
  }
}

export async function loadState(statePath) {
  try {
    const raw = await fs.readFile(statePath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || typeof parsed.games !== "object" || !parsed.games) {
      return { version: 1, games: {} };
    }
    return {
      version: parsed.version ?? 1,
      games: parsed.games,
    };
  } catch (err) {
    if (err.code === "ENOENT") {
      return { version: 1, games: {} };
    }
    throw new Error(`Failed to load state file "${statePath}": ${err.message}`);
  }
}

export async function saveStateAtomic(statePath, state) {
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  const tmpPath = `${statePath}.tmp-${process.pid}-${Date.now()}`;
  const serialized = `${JSON.stringify(state, null, 2)}\n`;
  try {
    await fs.writeFile(tmpPath, serialized, "utf8");
    await renameWithRetry(tmpPath, statePath);
  } catch (err) {
    await fs.rm(tmpPath, { force: true });
    throw err;
  }
}
