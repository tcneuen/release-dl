import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import {
  detectPlatform,
  isExtractableArchive,
  planAssetDestinations,
  stripArchiveExtension,
  validateAssetFilename,
} from "../src/platform.js";

describe("detectPlatform", () => {
  it("classifies real-world multi-OS release filename conventions", () => {
    assert.equal(detectPlatform("nebula-quest-v0.2.1-linux-x86_64.zip"), "linux");
    assert.equal(detectPlatform("nebula-quest-v0.2.1-macos-universal.zip"), "macos");
    assert.equal(detectPlatform("nebula-quest-v0.2.1-windows-x86_64.zip"), "windows");

    assert.equal(detectPlatform("PixelDrifter-v0.1.4-linux-x86_64.tar.gz"), "linux");
    assert.equal(detectPlatform("PixelDrifter-v0.1.4-macos-universal.zip"), "macos");
    assert.equal(detectPlatform("PixelDrifter-v0.1.4-windows-x86_64.zip"), "windows");

    assert.equal(detectPlatform("StarForge-Linux-v0.14.0.tar.gz"), "linux");
    assert.equal(detectPlatform("StarForge-macOS-v0.14.0.zip"), "macos");
    assert.equal(detectPlatform("StarForge-Windows-v0.14.0.zip"), "windows");
  });

  it("classifies standalone installers, android, and unknown assets", () => {
    assert.equal(detectPlatform("MyGame.AppImage"), "linux");
    assert.equal(detectPlatform("mygame_1.0.deb"), "linux");
    assert.equal(detectPlatform("MyGame-Setup.exe"), "windows");
    assert.equal(detectPlatform("MyGame.msi"), "windows");
    assert.equal(detectPlatform("MyGame.dmg"), "macos");
    assert.equal(detectPlatform("MyGame-osx.zip"), "macos");
    assert.equal(detectPlatform("MyGame.apk"), "android");
    assert.equal(detectPlatform("MyGame-android.zip"), "android");
    assert.equal(detectPlatform("soundtrack.zip"), "other");
  });
});

describe("archive helpers", () => {
  it("recognizes extractable archives and strips extensions", () => {
    assert.equal(isExtractableArchive("game.tar.gz"), true);
    assert.equal(isExtractableArchive("game.TGZ"), true);
    assert.equal(isExtractableArchive("game.zip"), true);
    assert.equal(isExtractableArchive("game.tar"), true);
    assert.equal(isExtractableArchive("game.AppImage"), false);
    assert.equal(isExtractableArchive("game.exe"), false);

    assert.equal(stripArchiveExtension("game-v1.tar.gz"), "game-v1");
    assert.equal(stripArchiveExtension("game-v1.zip"), "game-v1");
    assert.equal(stripArchiveExtension("game-v1.tgz"), "game-v1");
    assert.equal(stripArchiveExtension("game-v1.tar"), "game-v1");
  });
});

describe("validateAssetFilename", () => {
  it("rejects traversal and path separators", () => {
    assert.throws(() => validateAssetFilename("../evil.zip"));
    assert.throws(() => validateAssetFilename("sub/evil.zip"));
    assert.throws(() => validateAssetFilename("sub\\evil.zip"));
    assert.throws(() => validateAssetFilename(""));
  });
});

describe("planAssetDestinations", () => {
  it("extracts a single archive per platform directly into the platform folder", () => {
    const assets = [
      { id: 1, name: "StarForge-Linux-v0.14.0.tar.gz" },
      { id: 2, name: "StarForge-macOS-v0.14.0.zip" },
      { id: 3, name: "StarForge-Windows-v0.14.0.zip" },
    ];
    const plans = planAssetDestinations(assets);
    assert.deepEqual(
      plans.map((p) => ({ name: p.asset.name, platform: p.platform, mode: p.mode, relPath: p.relPath })),
      [
        { name: "StarForge-Linux-v0.14.0.tar.gz", platform: "linux", mode: "extract", relPath: "linux" },
        { name: "StarForge-macOS-v0.14.0.zip", platform: "macos", mode: "extract", relPath: "macos" },
        { name: "StarForge-Windows-v0.14.0.zip", platform: "windows", mode: "extract", relPath: "windows" },
      ]
    );
  });

  it("separates multiple assets in the same platform folder and disambiguates collisions", () => {
    const assets = [
      { id: 1, name: "game-linux.tar.gz" },
      { id: 2, name: "game-linux.zip" },
      { id: 3, name: "game-linux.AppImage" },
    ];
    const plans = planAssetDestinations(assets);
    assert.deepEqual(
      plans.map((p) => ({ mode: p.mode, relPath: p.relPath })),
      [
        { mode: "extract", relPath: path.join("linux", "game-linux") },
        { mode: "extract", relPath: path.join("linux", "game-linux-2") },
        { mode: "file", relPath: path.join("linux", "game-linux.AppImage") },
      ]
    );
  });

  it("keeps raw files when extract is false", () => {
    const assets = [{ id: 1, name: "StarForge-Linux-v0.14.0.tar.gz" }];
    const plans = planAssetDestinations(assets, { extract: false });
    assert.deepEqual(plans, [
      {
        asset: assets[0],
        platform: "linux",
        mode: "file",
        relPath: path.join("linux", "StarForge-Linux-v0.14.0.tar.gz"),
      },
    ]);
  });
});
