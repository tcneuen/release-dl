import fs from "node:fs";
import path from "node:path";

export const DEFAULT_EXCLUDES = [
  "*.sha256",
  "*.sha512",
  "*.md5",
  "*.sig",
  "*.asc",
  "*.blockmap",
  "*.zsync",
  "*CHECKSUMS*",
  "*SHA256SUMS*",
];

const REPO_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const ILLEGAL_NAME_CHARS = /[\/\\:*?"<>|\x00-\x1f]/;
const REGEX_LITERAL_PATTERN = /^\/(.+)\/([dgimsuvy]*)$/;

export function validateGameName(name) {
  if (typeof name !== "string" || name.length === 0) {
    throw new Error("Game name must be a non-empty string.");
  }
  if (name === "." || name === "..") {
    throw new Error(`Invalid game name "${name}": cannot be "." or "..".`);
  }
  if (name.trim() !== name) {
    throw new Error(`Invalid game name "${name}": cannot have leading or trailing whitespace.`);
  }
  if (name.endsWith(".")) {
    throw new Error(`Invalid game name "${name}": cannot end with a dot.`);
  }
  if (ILLEGAL_NAME_CHARS.test(name)) {
    throw new Error(
      `Invalid game name "${name}": contains path separator or illegal filesystem character.`
    );
  }
  return name;
}

export function validateRepo(repo) {
  if (typeof repo !== "string" || !REPO_PATTERN.test(repo)) {
    throw new Error(`Invalid GitHub repo "${repo}": expected "owner/repo".`);
  }
  const [owner, name] = repo.split("/");
  if (owner === "." || owner === ".." || name === "." || name === "..") {
    throw new Error(`Invalid GitHub repo "${repo}": invalid owner or repository segment.`);
  }
  return repo;
}

export function compilePattern(pattern) {
  if (typeof pattern !== "string" || pattern.length === 0) {
    throw new Error(`Invalid pattern "${pattern}": expected a non-empty string.`);
  }
  const regexMatch = pattern.match(REGEX_LITERAL_PATTERN);
  if (regexMatch) {
    const [, body, flags] = regexMatch;
    // Strip global/sticky flags so repeated .test() calls remain stateless.
    const safeFlags = flags.replace(/[gy]/g, "");
    return new RegExp(body, safeFlags);
  }

  let escaped = "";
  for (const ch of pattern) {
    if (ch === "*") {
      escaped += ".*";
    } else if (ch === "?") {
      escaped += ".";
    } else {
      escaped += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${escaped}$`, "i");
}

export function filterAssets(assets, { include = [], exclude = [] } = {}) {
  const includeRegexes = include.map(compilePattern);
  const excludeRegexes = exclude.map(compilePattern);

  return assets.filter((asset) => {
    const name = asset?.name ?? "";
    if (includeRegexes.length > 0 && !includeRegexes.some((re) => re.test(name))) {
      return false;
    }
    if (excludeRegexes.some((re) => re.test(name))) {
      return false;
    }
    return true;
  });
}

export function computeDefaultStagingDir(outputDir) {
  const resolved = path.resolve(outputDir);
  const parent = path.dirname(resolved);
  if (parent === resolved) {
    return {
      stagingDir: path.join(resolved, ".release-dl-staging"),
      insideOutput: true,
    };
  }
  return {
    stagingDir: path.join(parent, ".release-dl-staging"),
    insideOutput: false,
  };
}

function validatePatternArray(value, label) {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.length === 0)) {
    throw new Error(`${label} must be an array of non-empty strings.`);
  }
  // Validate patterns eagerly so config errors fail fast.
  for (const pattern of value) {
    compilePattern(pattern);
  }
  return [...value];
}

export function loadConfig(configPath, cliOverrides = {}) {
  const resolvedConfigPath = path.resolve(configPath);
  const configDir = path.dirname(resolvedConfigPath);

  let rawText;
  try {
    rawText = fs.readFileSync(resolvedConfigPath, "utf8");
  } catch (err) {
    throw new Error(`Failed to read config file "${resolvedConfigPath}": ${err.message}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(`Failed to parse JSON in "${resolvedConfigPath}": ${err.message}`);
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Config root must be a JSON object.");
  }

  let outputDir;
  if (cliOverrides.output) {
    outputDir = path.resolve(process.cwd(), cliOverrides.output);
  } else if (typeof parsed.outputDir === "string" && parsed.outputDir.trim().length > 0) {
    outputDir = path.resolve(configDir, parsed.outputDir);
  } else {
    throw new Error('Config must define a non-empty string "outputDir" (or pass --output).');
  }

  if (!Array.isArray(parsed.games)) {
    throw new Error('Config must define a "games" array.');
  }

  const globalExclude = validatePatternArray(parsed.exclude, "config.exclude") ?? [...DEFAULT_EXCLUDES];
  const globalInclude = validatePatternArray(parsed.include, "config.include") ?? [];

  const seenNames = new Set();
  const games = parsed.games.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`games[${index}] must be an object.`);
    }
    const name = validateGameName(entry.name);
    const nameKey = name.toLowerCase();
    if (seenNames.has(nameKey)) {
      throw new Error(`Duplicate game name "${name}" in config.`);
    }
    seenNames.add(nameKey);

    const repo = validateRepo(entry.repo);
    const include = validatePatternArray(entry.include, `games[${index}].include`) ?? [...globalInclude];
    const exclude = validatePatternArray(entry.exclude, `games[${index}].exclude`) ?? [...globalExclude];

    return {
      name,
      repo,
      include,
      exclude,
      prerelease: entry.prerelease === true,
      extract: entry.extract !== false,
      flatten: entry.flatten !== false,
      enabled: entry.enabled !== false,
    };
  });

  const { stagingDir, insideOutput } = computeDefaultStagingDir(outputDir);
  const stateFile = path.join(configDir, "state.json");

  return {
    configPath: resolvedConfigPath,
    outputDir,
    stagingDir,
    stagingInsideOutput: insideOutput,
    stateFile,
    exclude: globalExclude,
    games,
  };
}
