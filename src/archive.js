import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { renameWithRetry } from "./fs-utils.js";

const defaultExecFile = promisify(execFile);

const DRIVE_PREFIX_RE = /^[A-Za-z]:/;

function normalizeEntry(raw) {
  let normalized = raw.replace(/\\/g, "/");
  // Strip harmless leading "./" segments (common in bsdtar output for `-C dir .`).
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  return normalized;
}

export function validateArchiveEntries(entries) {
  for (const raw of entries) {
    const trimmed = String(raw).trim();
    if (!trimmed) continue;

    const normalized = normalizeEntry(trimmed);
    if (!normalized || normalized === ".") continue;

    if (normalized.startsWith("/")) {
      throw new Error(`Unsafe archive entry "${trimmed}": absolute paths are not allowed.`);
    }
    if (DRIVE_PREFIX_RE.test(normalized)) {
      throw new Error(`Unsafe archive entry "${trimmed}": drive-letter paths are not allowed.`);
    }
    const segments = normalized.split("/");
    if (segments.includes("..")) {
      throw new Error(`Unsafe archive entry "${trimmed}": path traversal ("..") is not allowed.`);
    }
  }
}

export function validateVerboseTarOutput(verboseOutput) {
  const lines = String(verboseOutput).split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    const modeChar = trimmed[0];
    if (modeChar !== "l" && modeChar !== "h") {
      continue;
    }

    // Standard tar -tvf format:
    // lrwxr-xr-x ... path -> target
    // hrwxr-xr-x ... path link to target
    let linkPart;
    let target;
    const arrowIdx = trimmed.indexOf(" -> ");
    const linkToIdx = trimmed.indexOf(" link to ");

    if (arrowIdx !== -1) {
      linkPart = trimmed.slice(0, arrowIdx);
      target = trimmed.slice(arrowIdx + 4).trim();
    } else if (linkToIdx !== -1) {
      linkPart = trimmed.slice(0, linkToIdx);
      target = trimmed.slice(linkToIdx + 9).trim();
    } else {
      continue;
    }

    const normalizedTarget = target.replace(/\\/g, "/");
    if (normalizedTarget.startsWith("/") || DRIVE_PREFIX_RE.test(normalizedTarget)) {
      throw new Error(`Unsafe archive link target "${target}": absolute targets are not allowed.`);
    }

    // Extract entry path from the end of linkPart (last whitespace-separated token).
    const parts = linkPart.trim().split(/\s+/);
    const entryRaw = parts[parts.length - 1] ?? "";
    const entryNorm = normalizeEntry(entryRaw);

    // Hardlinks in tar are relative to the archive root; symlinks are relative to parent dir.
    const baseDir =
      modeChar === "h" ? "" : path.posix.dirname(entryNorm === "." ? "" : entryNorm);
    const resolved = path.posix.normalize(
      baseDir && baseDir !== "." ? `${baseDir}/${normalizedTarget}` : normalizedTarget
    );

    if (resolved === ".." || resolved.startsWith("../") || resolved.startsWith("/")) {
      throw new Error(
        `Unsafe archive link "${entryRaw}" -> "${target}": target escapes extraction directory.`
      );
    }
  }
}

async function listAndValidateArchive(archivePath, { execFileFn, platform }) {
  const isZip = archivePath.toLowerCase().endsWith(".zip");

  if (platform !== "win32" && isZip) {
    try {
      const { stdout } = await execFileFn("unzip", ["-Z1", archivePath], {
        maxBuffer: 20 * 1024 * 1024,
      });
      validateArchiveEntries(stdout.split(/\r?\n/));
      return { tool: "unzip" };
    } catch (err) {
      if (err.code !== "ENOENT") {
        throw err;
      }
      // Fall through to tar if unzip is unavailable.
    }
  }

  const { stdout: listOut } = await execFileFn("tar", ["-tf", archivePath], {
    maxBuffer: 20 * 1024 * 1024,
  });
  validateArchiveEntries(listOut.split(/\r?\n/));

  const { stdout: verboseOut } = await execFileFn("tar", ["-tvf", archivePath], {
    maxBuffer: 20 * 1024 * 1024,
  });
  validateVerboseTarOutput(verboseOut);

  return { tool: "tar" };
}

export async function extractArchive(
  archivePath,
  destDir,
  { flatten = true, execFileFn = defaultExecFile, platform = process.platform } = {}
) {
  const { tool } = await listAndValidateArchive(archivePath, { execFileFn, platform });

  const parentDir = path.dirname(destDir);
  await fs.mkdir(parentDir, { recursive: true });

  const tempExtractDir = `${destDir}.__extract`;
  await fs.rm(tempExtractDir, { recursive: true, force: true });
  await fs.mkdir(tempExtractDir, { recursive: true });

  try {
    if (tool === "unzip") {
      await execFileFn("unzip", ["-q", "-o", archivePath, "-d", tempExtractDir], {
        maxBuffer: 20 * 1024 * 1024,
      });
    } else {
      await execFileFn("tar", ["-xf", archivePath, "-C", tempExtractDir], {
        maxBuffer: 20 * 1024 * 1024,
      });
    }

    await fs.rm(destDir, { recursive: true, force: true });

    let moveSource = tempExtractDir;
    if (flatten) {
      const entries = await fs.readdir(tempExtractDir, { withFileTypes: true });
      const filtered = entries.filter((entry) => entry.name !== "__MACOSX");
      const candidates = filtered.length > 0 ? filtered : entries;

      if (candidates.length === 1 && candidates[0].isDirectory()) {
        moveSource = path.join(tempExtractDir, candidates[0].name);
      }
    }

    await renameWithRetry(moveSource, destDir);
  } finally {
    await fs.rm(tempExtractDir, { recursive: true, force: true });
  }
}
