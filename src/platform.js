import path from "node:path";

const ILLEGAL_FILENAME_CHARS = /[\/\\:*?"<>|\x00-\x1f]/;

const LINUX_EXTENSIONS = [".appimage", ".deb", ".rpm", ".flatpak", ".snap"];
const WINDOWS_EXTENSIONS = [".exe", ".msi"];
const MACOS_EXTENSIONS = [".dmg", ".pkg"];
const ANDROID_EXTENSIONS = [".apk", ".aab"];

const LINUX_TOKEN_RE = /(?:^|[-_.])(linux|steamos|ubuntu|debian|fedora|arch|appimage)(?:[-_.]|$)/i;
const WINDOWS_TOKEN_RE = /(?:^|[-_.])(windows|win64|win32|win|mingw|msvc)(?:[-_.]|$)/i;
const MACOS_TOKEN_RE = /(?:^|[-_.])(macos|osx|darwin|mac)(?:[-_.]|$)/i;
const ANDROID_TOKEN_RE = /(?:^|[-_.])android(?:[-_.]|$)/i;

const ARCHIVE_EXTENSIONS = [".tar.gz", ".tgz", ".zip", ".tar"];

export function detectPlatform(filename) {
  const lower = filename.toLowerCase();

  if (LINUX_EXTENSIONS.some((ext) => lower.endsWith(ext)) || LINUX_TOKEN_RE.test(filename)) {
    return "linux";
  }
  if (WINDOWS_EXTENSIONS.some((ext) => lower.endsWith(ext)) || WINDOWS_TOKEN_RE.test(filename)) {
    return "windows";
  }
  if (MACOS_EXTENSIONS.some((ext) => lower.endsWith(ext)) || MACOS_TOKEN_RE.test(filename)) {
    return "macos";
  }
  if (ANDROID_EXTENSIONS.some((ext) => lower.endsWith(ext)) || ANDROID_TOKEN_RE.test(filename)) {
    return "android";
  }
  return "other";
}

export function isExtractableArchive(filename) {
  const lower = filename.toLowerCase();
  return ARCHIVE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export function stripArchiveExtension(filename) {
  const lower = filename.toLowerCase();
  for (const ext of ARCHIVE_EXTENSIONS) {
    if (lower.endsWith(ext)) {
      return filename.slice(0, -ext.length);
    }
  }
  return filename;
}

export function validateAssetFilename(name) {
  if (typeof name !== "string" || name.length === 0) {
    throw new Error("Asset filename must be a non-empty string.");
  }
  if (name === "." || name === ".." || name.includes("..")) {
    throw new Error(`Unsafe asset filename "${name}".`);
  }
  if (ILLEGAL_FILENAME_CHARS.test(name)) {
    throw new Error(`Unsafe asset filename "${name}": contains path separator or illegal character.`);
  }
  if (name.endsWith(".") || name.trim() !== name) {
    throw new Error(`Unsafe asset filename "${name}": invalid leading/trailing whitespace or dot.`);
  }
  return name;
}

function makeUniqueName(baseName, usedLower) {
  let candidate = baseName;
  let counter = 2;
  while (usedLower.has(candidate.toLowerCase())) {
    const ext = path.extname(baseName);
    const stem = ext ? baseName.slice(0, -ext.length) : baseName;
    candidate = ext ? `${stem}-${counter}${ext}` : `${baseName}-${counter}`;
    counter += 1;
  }
  usedLower.add(candidate.toLowerCase());
  return candidate;
}

export function planAssetDestinations(assets, { extract = true, flatten = true } = {}) {
  const buckets = new Map();

  for (const asset of assets) {
    validateAssetFilename(asset.name);
    const platform = detectPlatform(asset.name);
    if (!buckets.has(platform)) {
      buckets.set(platform, []);
    }
    buckets.get(platform).push(asset);
  }

  const plans = [];

  for (const [platform, bucket] of buckets) {
    const usedNames = new Set();

    if (bucket.length === 1 && extract !== false && isExtractableArchive(bucket[0].name)) {
      plans.push({
        asset: bucket[0],
        platform,
        mode: "extract",
        relPath: platform,
        flatten,
      });
      continue;
    }

    for (const asset of bucket) {
      if (extract !== false && isExtractableArchive(asset.name)) {
        const rawStem = stripArchiveExtension(asset.name) || "archive";
        const uniqueStem = makeUniqueName(rawStem, usedNames);
        plans.push({
          asset,
          platform,
          mode: "extract",
          relPath: path.join(platform, uniqueStem),
          flatten,
        });
      } else {
        const uniqueFilename = makeUniqueName(asset.name, usedNames);
        plans.push({
          asset,
          platform,
          mode: "file",
          relPath: path.join(platform, uniqueFilename),
        });
      }
    }
  }

  return plans;
}
