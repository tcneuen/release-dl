import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  DEFAULT_EXCLUDES,
  compilePattern,
  computeDefaultStagingDir,
  filterAssets,
  loadConfig,
  validateGameName,
  validateRepo,
} from "../src/config.js";

const tempDirs = [];

async function makeTempDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gr-config-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("validateGameName", () => {
  it("accepts clean game names", () => {
    assert.equal(validateGameName("nebula-quest"), "nebula-quest");
    assert.equal(validateGameName("Pixel_Drifter.2"), "Pixel_Drifter.2");
  });

  it("rejects empty, traversal, whitespace, trailing dot, and illegal chars", () => {
    for (const bad of [
      "",
      ".",
      "..",
      "../escape",
      "a/b",
      "a\\b",
      "bad:name",
      "bad*name",
      "bad?name",
      'bad"name',
      "bad<name",
      "bad>name",
      "bad|name",
      "leading ",
      " trailing",
      "trailing.",
      "ctrl\x01char",
    ]) {
      assert.throws(() => validateGameName(bad), `Expected "${bad}" to throw`);
    }
  });
});

describe("validateRepo", () => {
  it("accepts valid owner/repo strings", () => {
    assert.equal(validateRepo("acme-games/nebula-quest"), "acme-games/nebula-quest");
    assert.equal(validateRepo("org.name/repo_1-2"), "org.name/repo_1-2");
  });

  it("rejects malformed repo strings", () => {
    for (const bad of ["", "just-name", "a/b/c", "../repo", "owner/..", "owner/bad space"]) {
      assert.throws(() => validateRepo(bad), `Expected "${bad}" to throw`);
    }
  });
});

describe("compilePattern and filterAssets", () => {
  it("matches case-insensitive globs and regex literals", () => {
    assert.equal(compilePattern("*.zip").test("GAME.ZIP"), true);
    assert.equal(compilePattern("*.zip").test("game.tar.gz"), false);
    assert.equal(compilePattern("game-v?.zip").test("game-v1.zip"), true);
    assert.equal(compilePattern("/linux-(x86_64|arm64)/i").test("foo-Linux-x86_64.tar.gz"), true);
  });

  it("filters out default excludes while keeping game archives", () => {
    const assets = [
      { name: "nebula-quest-v0.2.1-linux-x86_64.zip" },
      { name: "SHA256SUMS.txt" },
      { name: "game.zip.sha256" },
      { name: "game.zip.sha512" },
      { name: "game.md5" },
      { name: "game.sig" },
      { name: "game.asc" },
      { name: "app.blockmap" },
      { name: "app.AppImage.zsync" },
      { name: "CHECKSUMS.txt" },
      { name: "game-windows.zip" },
    ];
    const kept = filterAssets(assets, { exclude: DEFAULT_EXCLUDES });
    assert.deepEqual(
      kept.map((a) => a.name),
      ["nebula-quest-v0.2.1-linux-x86_64.zip", "game-windows.zip"]
    );
  });

  it("applies include before exclude", () => {
    const assets = [
      { name: "game-linux.tar.gz" },
      { name: "game-linux-debug.tar.gz" },
      { name: "game-windows.zip" },
    ];
    const kept = filterAssets(assets, {
      include: ["*linux*"],
      exclude: ["*debug*"],
    });
    assert.deepEqual(
      kept.map((a) => a.name),
      ["game-linux.tar.gz"]
    );
  });

  it("strips global flag from regex literals so repeated tests are deterministic", () => {
    const assets = [{ name: "a.zip" }, { name: "b.zip" }, { name: "c.zip" }];
    const kept = filterAssets(assets, { include: ["/\\.zip$/g"] });
    assert.equal(kept.length, 3);
  });
});

describe("computeDefaultStagingDir", () => {
  it("places staging directory as a sibling outside normal outputDir", () => {
    const base = path.resolve(os.tmpdir(), "syncthing", "games");
    const result = computeDefaultStagingDir(base);
    assert.equal(result.insideOutput, false);
    assert.equal(result.stagingDir, path.join(path.dirname(base), ".release-dl-staging"));
  });

  it("falls back inside outputDir when outputDir is a filesystem root", () => {
    const root = path.parse(process.cwd()).root;
    const result = computeDefaultStagingDir(root);
    assert.equal(result.insideOutput, true);
    assert.equal(result.stagingDir, path.join(root, ".release-dl-staging"));
  });
});

describe("loadConfig", () => {
  it("loads config with defaults, resolves paths, and supports CLI output override", async () => {
    const dir = await makeTempDir();
    const cfgPath = path.join(dir, "games.json");
    await fs.writeFile(
      cfgPath,
      JSON.stringify({
        outputDir: "./sync-out",
        games: [
          { name: "game-a", repo: "org/game-a" },
          {
            name: "game-b",
            repo: "org/game-b",
            prerelease: true,
            extract: false,
            flatten: false,
            enabled: false,
            exclude: ["*.pdb"],
          },
        ],
      })
    );

    const cfg = loadConfig(cfgPath);
    assert.equal(cfg.outputDir, path.join(dir, "sync-out"));
    assert.equal(cfg.stateFile, path.join(dir, "state.json"));
    assert.equal(cfg.stagingDir, path.join(dir, ".release-dl-staging"));
    assert.equal(cfg.stagingInsideOutput, false);
    assert.equal(cfg.games[0].prerelease, false);
    assert.equal(cfg.games[0].extract, true);
    assert.equal(cfg.games[0].flatten, true);
    assert.equal(cfg.games[0].enabled, true);
    assert.deepEqual(cfg.games[0].exclude, DEFAULT_EXCLUDES);
    assert.deepEqual(cfg.games[1].exclude, ["*.pdb"]);
    assert.equal(cfg.games[1].prerelease, true);
    assert.equal(cfg.games[1].extract, false);
    assert.equal(cfg.games[1].flatten, false);
    assert.equal(cfg.games[1].enabled, false);

    const overrideOut = path.join(dir, "custom-out");
    const cfgOverride = loadConfig(cfgPath, { output: overrideOut });
    assert.equal(cfgOverride.outputDir, overrideOut);
  });

  it("rejects duplicate game names (case-insensitive)", async () => {
    const dir = await makeTempDir();
    const cfgPath = path.join(dir, "games.json");
    await fs.writeFile(
      cfgPath,
      JSON.stringify({
        outputDir: "./out",
        games: [
          { name: "StarForge", repo: "acme-games/star-forge" },
          { name: "starforge", repo: "other/star-forge" },
        ],
      })
    );

    assert.throws(() => loadConfig(cfgPath), /Duplicate game name/);
  });

  it("rejects traversal game name in config", async () => {
    const dir = await makeTempDir();
    const cfgPath = path.join(dir, "games.json");
    await fs.writeFile(
      cfgPath,
      JSON.stringify({
        outputDir: "./out",
        games: [{ name: "../oops", repo: "org/repo" }],
      })
    );

    assert.throws(() => loadConfig(cfgPath), /Invalid game name/);
  });
});
