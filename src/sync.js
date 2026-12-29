import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { extractArchive } from "./archive.js";
import { filterAssets } from "./config.js";
import {
  atomicSwapDir,
  ensureExecutableIfPosix,
  pathExists,
  renameWithRetry,
} from "./fs-utils.js";
import { downloadAsset, fetchLatestRelease } from "./github.js";
import { planAssetDestinations } from "./platform.js";

function sameSortedIds(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
    return false;
  }
  const sortedA = [...a].sort((x, y) => Number(x) - Number(y));
  const sortedB = [...b].sort((x, y) => Number(x) - Number(y));
  return sortedA.every((val, idx) => val === sortedB[idx]);
}

function redact(message, token) {
  if (!token) return message;
  return String(message).replaceAll(token, "[REDACTED]");
}

const defaultLogger = {
  info: (msg) => console.log(msg),
  warn: (msg) => console.warn(msg),
  error: (msg) => console.error(msg),
};

export async function syncGames({
  config,
  state,
  saveState = async () => {},
  token = null,
  dryRun = false,
  force = false,
  gameFilter = [],
  fetchFn = fetch,
  execFileFn,
  logger = defaultLogger,
  platform = process.platform,
  apiBase,
  swapDirFn = atomicSwapDir,
} = {}) {
  if (!state.games || typeof state.games !== "object") {
    state.games = {};
  }

  const configuredNames = new Map(config.games.map((g) => [g.name.toLowerCase(), g.name]));
  const filterSet = new Set();
  for (const name of gameFilter) {
    const key = String(name).toLowerCase();
    if (!configuredNames.has(key)) {
      throw new Error(`Unknown game "${name}" in --game filter.`);
    }
    filterSet.add(key);
  }

  if (config.stagingInsideOutput) {
    logger.warn(
      `[warn] outputDir is a filesystem root; staging inside "${config.stagingDir}". Add ".release-dl-staging" to your Syncthing .stignore file.`
    );
  }

  const summary = {
    updated: [],
    upToDate: [],
    dryRun: [],
    skipped: [],
    failed: [],
    results: [],
  };

  for (const game of config.games) {
    if (filterSet.size > 0 && !filterSet.has(game.name.toLowerCase())) {
      continue;
    }

    if (!game.enabled) {
      logger.info(`[skip] ${game.name} (disabled)`);
      summary.skipped.push(game.name);
      summary.results.push({ name: game.name, status: "skipped" });
      continue;
    }

    const finalGameDir = path.join(config.outputDir, game.name);
    const prevState = state.games[game.name];

    try {
      const folderExists = await pathExists(finalGameDir);
      const requestEtag = !force && folderExists && prevState?.etag ? prevState.etag : undefined;

      const releaseResult = await fetchLatestRelease(game.repo, {
        prerelease: game.prerelease,
        etag: requestEtag,
        token,
        fetchFn,
        apiBase,
      });

      if (releaseResult.notModified) {
        logger.info(`[ok]   ${game.name}: up to date (${prevState.tag})`);
        summary.upToDate.push(game.name);
        summary.results.push({ name: game.name, status: "up-to-date", tag: prevState.tag });
        continue;
      }

      const { release, etag: nextEtag } = releaseResult;
      const allAssets = Array.isArray(release.assets) ? release.assets : [];
      const matchedAssets = filterAssets(allAssets, {
        include: game.include,
        exclude: game.exclude,
      });

      if (matchedAssets.length === 0) {
        const available = allAssets.map((a) => a.name);
        const detail =
          available.length > 0
            ? `Available assets: ${available.join(", ")}`
            : "The release has no attached assets.";
        throw new Error(
          `No matching assets for ${game.name} (${game.repo}@${release.tag_name}). ${detail}`
        );
      }

      const assetIds = matchedAssets.map((a) => a.id);
      const isUpToDate =
        !force &&
        folderExists &&
        prevState &&
        prevState.tag === release.tag_name &&
        sameSortedIds(prevState.assetIds, assetIds);

      if (isUpToDate) {
        if (nextEtag && nextEtag !== prevState.etag) {
          prevState.etag = nextEtag;
          await saveState(state);
        }
        logger.info(`[ok]   ${game.name}: up to date (${release.tag_name})`);
        summary.upToDate.push(game.name);
        summary.results.push({ name: game.name, status: "up-to-date", tag: release.tag_name });
        continue;
      }

      const plans = planAssetDestinations(matchedAssets, {
        extract: game.extract,
        flatten: game.flatten,
      });

      if (dryRun) {
        logger.info(
          `[dry]  ${game.name}: would sync ${game.repo}@${release.tag_name} (${plans.length} asset${plans.length === 1 ? "" : "s"})`
        );
        for (const plan of plans) {
          const action = plan.mode === "extract" ? "extract ->" : "save    ->";
          logger.info(`       ${plan.asset.name} (${action} ${path.join(game.name, plan.relPath)})`);
        }
        summary.dryRun.push(game.name);
        summary.results.push({
          name: game.name,
          status: "dry-run",
          tag: release.tag_name,
          plans,
        });
        continue;
      }

      logger.info(
        `[sync] ${game.name}: downloading ${game.repo}@${release.tag_name} (${plans.length} asset${plans.length === 1 ? "" : "s"})...`
      );

      const runId = `${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
      const runDownloadsDir = path.join(config.stagingDir, `${game.name}-${runId}-dl`);
      const runStagedDir = path.join(config.stagingDir, `${game.name}-${runId}-stage`);
      const runBackupDir = path.join(config.stagingDir, `${game.name}-${runId}-bak`);

      await fs.mkdir(runDownloadsDir, { recursive: true });
      await fs.mkdir(runStagedDir, { recursive: true });

      try {
        for (const plan of plans) {
          const downloadPath = path.join(runDownloadsDir, plan.asset.name);
          await downloadAsset(plan.asset, downloadPath, { token, fetchFn, apiBase });

          const destPath = path.join(runStagedDir, plan.relPath);
          if (plan.mode === "extract") {
            await extractArchive(downloadPath, destPath, {
              flatten: plan.flatten,
              execFileFn,
              platform,
            });
          } else {
            await fs.mkdir(path.dirname(destPath), { recursive: true });
            await renameWithRetry(downloadPath, destPath);
            await ensureExecutableIfPosix(destPath, platform);
          }

          logger.info(`       ${plan.asset.name} -> ${path.join(game.name, plan.relPath)}`);
        }

        await swapDirFn(runStagedDir, finalGameDir, runBackupDir);

        state.games[game.name] = {
          repo: game.repo,
          tag: release.tag_name,
          releaseId: release.id ?? null,
          etag: nextEtag ?? null,
          assetIds,
          assets: plans.map((p) => ({
            id: p.asset.id,
            name: p.asset.name,
            platform: p.platform,
            relPath: p.relPath,
          })),
          updatedAt: new Date().toISOString(),
        };
        await saveState(state);

        logger.info(`[done] ${game.name}: updated to ${release.tag_name}`);
        summary.updated.push(game.name);
        summary.results.push({
          name: game.name,
          status: "updated",
          tag: release.tag_name,
          plans,
        });
      } finally {
        await fs.rm(runDownloadsDir, { recursive: true, force: true });
        await fs.rm(runStagedDir, { recursive: true, force: true });
      }
    } catch (err) {
      const message = redact(err.message || String(err), token);
      logger.error(`[fail] ${game.name}: ${message}`);
      summary.failed.push({ name: game.name, error: message });
      summary.results.push({ name: game.name, status: "failed", error: message });
    }
  }

  return summary;
}
