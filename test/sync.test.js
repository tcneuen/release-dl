import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { promisify } from "node:util";
import { DEFAULT_EXCLUDES, computeDefaultStagingDir } from "../src/config.js";
import { syncGames } from "../src/sync.js";

const execFileAsync = promisify(execFile);
const tempDirs = [];

async function makeTempDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gr-sync-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop(), { recursive: true, force: true });
  }
});

async function makeZipBuffer(dir, folderName, fileName, content) {
  const src = path.join(dir, `src-${Math.random().toString(36).slice(2)}`);
  await fs.mkdir(path.join(src, folderName), { recursive: true });
  await fs.writeFile(path.join(src, folderName, fileName), content);
  const archive = path.join(dir, `arch-${Math.random().toString(36).slice(2)}.zip`);
  if (process.platform === "win32") {
    await execFileAsync("tar", ["-a", "-cf", archive, "-C", src, folderName]);
  } else {
    await execFileAsync("zip", ["-rq", archive, folderName], { cwd: src });
  }
  return fs.readFile(archive);
}

function makeConfig(rootDir, games) {
  const outputDir = path.join(rootDir, "downloads");
  const { stagingDir, insideOutput } = computeDefaultStagingDir(outputDir);
  return {
    outputDir,
    stagingDir,
    stagingInsideOutput: insideOutput,
    stateFile: path.join(rootDir, "state.json"),
    exclude: DEFAULT_EXCLUDES,
    games: games.map((g) => ({
      include: [],
      exclude: DEFAULT_EXCLUDES,
      prerelease: false,
      extract: true,
      flatten: true,
      enabled: true,
      ...g,
    })),
  };
}

const silentLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

describe("syncGames integration", () => {
  it("syncs multi-OS release, skips via ETag, and re-downloads without ETag when folder is deleted", async () => {
    const dir = await makeTempDir();
    const linuxZip = await makeZipBuffer(dir, "star-forge-linux-v1", "star-forge.x86_64", "linux-v1");
    const winZip = await makeZipBuffer(dir, "star-forge-win-v1", "star-forge.exe", "win-v1");

    const seenIfNoneMatch = [];
    const fetchFn = async (url, opts) => {
      if (url.endsWith("/repos/acme-games/star-forge/releases/latest")) {
        seenIfNoneMatch.push(opts.headers["If-None-Match"]);
        if (opts.headers["If-None-Match"] === '"v1-etag"') {
          return new Response(null, { status: 304, headers: { etag: '"v1-etag"' } });
        }
        return new Response(
          JSON.stringify({
            id: 100,
            tag_name: "v1.0.0",
            assets: [
              {
                id: 1,
                name: "StarForge-Linux-v1.0.0.zip",
                browser_download_url: "https://cdn.example/star-forge-linux.zip",
                size: linuxZip.length,
              },
              {
                id: 2,
                name: "StarForge-Windows-v1.0.0.zip",
                browser_download_url: "https://cdn.example/star-forge-win.zip",
                size: winZip.length,
              },
              {
                id: 3,
                name: "SHA256SUMS.txt",
                browser_download_url: "https://cdn.example/SHA256SUMS.txt",
                size: 10,
              },
            ],
          }),
          { status: 200, headers: { etag: '"v1-etag"' } }
        );
      }
      if (url === "https://cdn.example/star-forge-linux.zip") {
        return new Response(linuxZip, { status: 200 });
      }
      if (url === "https://cdn.example/star-forge-win.zip") {
        return new Response(winZip, { status: 200 });
      }
      return new Response("unexpected", { status: 404 });
    };

    const config = makeConfig(dir, [{ name: "star-forge", repo: "acme-games/star-forge" }]);
    const state = { version: 1, games: {} };

    // 1. Fresh download
    const first = await syncGames({ config, state, fetchFn, logger: silentLogger });
    assert.deepEqual(first.updated, ["star-forge"]);
    assert.equal(
      await fs.readFile(path.join(config.outputDir, "star-forge", "linux", "star-forge.x86_64"), "utf8"),
      "linux-v1"
    );
    assert.equal(
      await fs.readFile(path.join(config.outputDir, "star-forge", "windows", "star-forge.exe"), "utf8"),
      "win-v1"
    );
    assert.equal(seenIfNoneMatch[0], undefined);

    // 2. Second run skips via ETag 304
    const second = await syncGames({ config, state, fetchFn, logger: silentLogger });
    assert.deepEqual(second.upToDate, ["star-forge"]);
    assert.equal(seenIfNoneMatch[1], '"v1-etag"');

    // 3. Delete output folder -> next run must NOT send If-None-Match and must re-download
    await fs.rm(path.join(config.outputDir, "star-forge"), { recursive: true, force: true });
    const third = await syncGames({ config, state, fetchFn, logger: silentLogger });
    assert.deepEqual(third.updated, ["star-forge"]);
    assert.equal(seenIfNoneMatch[2], undefined);
    assert.equal(
      await fs.readFile(path.join(config.outputDir, "star-forge", "linux", "star-forge.x86_64"), "utf8"),
      "linux-v1"
    );
  });

  it("preserves existing version and cleans staging when a later asset download fails", async () => {
    const dir = await makeTempDir();
    const v1Zip = await makeZipBuffer(dir, "game-v1", "game.bin", "v1");
    const v2Zip = await makeZipBuffer(dir, "game-v2", "game.bin", "v2");

    let releaseVersion = 1;
    const fetchFn = async (url) => {
      if (url.endsWith("/releases/latest")) {
        if (releaseVersion === 1) {
          return new Response(
            JSON.stringify({
              id: 1,
              tag_name: "v1.0.0",
              assets: [
                {
                  id: 10,
                  name: "game-linux.zip",
                  browser_download_url: "https://cdn.example/v1-linux.zip",
                  size: v1Zip.length,
                },
              ],
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            id: 2,
            tag_name: "v2.0.0",
            assets: [
              {
                id: 20,
                name: "game-linux.zip",
                browser_download_url: "https://cdn.example/v2-linux.zip",
                size: v2Zip.length,
              },
              {
                id: 21,
                name: "game-windows.zip",
                browser_download_url: "https://cdn.example/v2-windows-fail.zip",
                size: 50,
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (url === "https://cdn.example/v1-linux.zip") return new Response(v1Zip, { status: 200 });
      if (url === "https://cdn.example/v2-linux.zip") return new Response(v2Zip, { status: 200 });
      return new Response("boom", { status: 500 });
    };

    const config = makeConfig(dir, [{ name: "my-game", repo: "org/my-game" }]);
    const state = { version: 1, games: {} };

    await syncGames({ config, state, fetchFn, logger: silentLogger });
    releaseVersion = 2;

    const result = await syncGames({ config, state, fetchFn, logger: silentLogger });
    assert.equal(result.failed.length, 1);
    assert.equal(state.games["my-game"].tag, "v1.0.0");
    assert.equal(
      await fs.readFile(path.join(config.outputDir, "my-game", "linux", "game.bin"), "utf8"),
      "v1"
    );

    const stagingEntries = await fs.readdir(config.stagingDir);
    assert.deepEqual(stagingEntries, []);
  });

  it("supports --dry-run, --force, --game filter, disabled games, and continues past failures", async () => {
    const dir = await makeTempDir();
    const okZip = await makeZipBuffer(dir, "good-v1", "run.bin", "good");

    const fetchFn = async (url) => {
      if (url.includes("/org/good/")) {
        return new Response(
          JSON.stringify({
            id: 1,
            tag_name: "v1.0.0",
            assets: [
              {
                id: 11,
                name: "good-linux.zip",
                browser_download_url: "https://cdn.example/good.zip",
                size: okZip.length,
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (url.includes("/org/empty/")) {
        return new Response(
          JSON.stringify({
            id: 2,
            tag_name: "v1.0.0",
            assets: [{ id: 22, name: "SHA256SUMS.txt", browser_download_url: "https://cdn.example/s" }],
          }),
          { status: 200 }
        );
      }
      if (url === "https://cdn.example/good.zip") {
        return new Response(okZip, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const config = makeConfig(dir, [
      { name: "good", repo: "org/good" },
      { name: "empty", repo: "org/empty" },
      { name: "off", repo: "org/off", enabled: false },
    ]);
    const state = { version: 1, games: {} };

    // Dry run must not write output or state
    const dry = await syncGames({ config, state, dryRun: true, fetchFn, logger: silentLogger });
    assert.deepEqual(dry.dryRun, ["good"]);
    assert.deepEqual(dry.skipped, ["off"]);
    assert.equal(dry.failed.length, 1);
    assert.equal(dry.failed[0].name, "empty");
    assert.deepEqual(state.games, {});
    await assert.rejects(() => fs.access(config.outputDir));

    // Game filter runs only "good"
    const filtered = await syncGames({
      config,
      state,
      gameFilter: ["good"],
      fetchFn,
      logger: silentLogger,
    });
    assert.deepEqual(filtered.updated, ["good"]);
    assert.equal(filtered.failed.length, 0);

    // Force re-downloads even though tag & assetIds match
    const forced = await syncGames({
      config,
      state,
      gameFilter: ["good"],
      force: true,
      fetchFn,
      logger: silentLogger,
    });
    assert.deepEqual(forced.updated, ["good"]);

    // Unknown --game throws
    await assert.rejects(
      () => syncGames({ config, state, gameFilter: ["nope"], fetchFn, logger: silentLogger }),
      /Unknown game/
    );
  });

  it("rolls back existing folder if swapDir fails on update", async () => {
    const dir = await makeTempDir();
    const v1Zip = await makeZipBuffer(dir, "app-v1", "app.bin", "v1");
    const v2Zip = await makeZipBuffer(dir, "app-v2", "app.bin", "v2");

    let tag = "v1.0.0";
    const fetchFn = async (url) => {
      if (url.endsWith("/releases/latest")) {
        const zip = tag === "v1.0.0" ? v1Zip : v2Zip;
        return new Response(
          JSON.stringify({
            id: tag === "v1.0.0" ? 1 : 2,
            tag_name: tag,
            assets: [
              {
                id: tag === "v1.0.0" ? 1 : 2,
                name: "app-linux.zip",
                browser_download_url: `https://cdn.example/${tag}.zip`,
                size: zip.length,
              },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response(tag === "v1.0.0" ? v1Zip : v2Zip, { status: 200 });
    };

    const config = makeConfig(dir, [{ name: "app", repo: "org/app" }]);
    const state = { version: 1, games: {} };

    await syncGames({ config, state, fetchFn, logger: silentLogger });
    tag = "v2.0.0";

    const failSwap = async () => {
      throw new Error("simulated swap failure");
    };
    const res = await syncGames({
      config,
      state,
      fetchFn,
      swapDirFn: failSwap,
      logger: silentLogger,
    });
    assert.equal(res.failed.length, 1);
    assert.match(res.failed[0].error, /simulated swap failure/);
    assert.equal(state.games.app.tag, "v1.0.0");
    assert.equal(
      await fs.readFile(path.join(config.outputDir, "app", "linux", "app.bin"), "utf8"),
      "v1"
    );
  });
});
