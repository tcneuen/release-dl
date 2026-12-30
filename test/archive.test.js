import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { promisify } from "node:util";
import {
  extractArchive,
  validateArchiveEntries,
  validateVerboseTarOutput,
} from "../src/archive.js";

const execFileAsync = promisify(execFile);
const tempDirs = [];

async function makeTempDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gr-archive-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("validateArchiveEntries", () => {
  it("allows safe relative paths including leading ./", () => {
    assert.doesNotThrow(() =>
      validateArchiveEntries([
        ".",
        "./",
        "./game/bin/mygame",
        "game/assets/sprite.png",
        "README.txt",
        "",
      ])
    );
  });

  it("rejects traversal and absolute paths", () => {
    assert.throws(() => validateArchiveEntries(["../evil.txt"]), /path traversal/);
    assert.throws(() => validateArchiveEntries(["./foo/../../evil.txt"]), /path traversal/);
    assert.throws(() => validateArchiveEntries(["foo\\..\\..\\evil.txt"]), /path traversal/);
    assert.throws(() => validateArchiveEntries(["/etc/passwd"]), /absolute paths/);
    assert.throws(() => validateArchiveEntries(["C:\\Windows\\system32\\cmd.exe"]), /drive-letter/);
  });
});

describe("validateVerboseTarOutput", () => {
  it("allows regular files and internal relative symlinks", () => {
    const output = [
      "-rwxr-xr-x  0 user group 1234 Dec 29 12:00 app/bin/game",
      "lrwxr-xr-x  0 user group    0 Dec 29 12:00 app/bin/latest -> game",
      "lrwxr-xr-x  0 user group    0 Dec 29 12:00 app/lib/sub/link -> ../other.so",
    ].join("\n");
    assert.doesNotThrow(() => validateVerboseTarOutput(output));
  });

  it("rejects escaping symlinks, absolute symlinks, and escaping hardlinks", () => {
    assert.throws(
      () =>
        validateVerboseTarOutput(
          "lrwxr-xr-x  0 user group    0 Dec 29 12:00 app/evil -> ../../etc/passwd"
        ),
      /escapes extraction directory/
    );
    assert.throws(
      () =>
        validateVerboseTarOutput("lrwxr-xr-x  0 user group    0 Dec 29 12:00 app/evil -> /etc/passwd"),
      /absolute targets/
    );
    assert.throws(
      () =>
        validateVerboseTarOutput(
          "hrwxr-xr-x  0 user group    0 Dec 29 12:00 app/evil link to ../outside"
        ),
      /escapes extraction directory/
    );
  });
});

describe("extractArchive", () => {
  it("extracts a real .zip and flattens a single top-level wrapper folder (including same-name collision)", async () => {
    const dir = await makeTempDir();
    const src = path.join(dir, "src");
    // Same inner dir name as destination dir ("game") verifies no collision on flatten.
    await fs.mkdir(path.join(src, "game", "data"), { recursive: true });
    await fs.writeFile(path.join(src, "game", "data", "hello.txt"), "zip-content");

    const archive = path.join(dir, "game.zip");
    if (process.platform === "win32") {
      await execFileAsync("tar", ["-a", "-cf", archive, "-C", src, "game"]);
    } else {
      await execFileAsync("zip", ["-rq", archive, "game"], { cwd: src });
    }

    const dest = path.join(dir, "out", "game");
    await extractArchive(archive, dest, { flatten: true });

    const content = await fs.readFile(path.join(dest, "data", "hello.txt"), "utf8");
    assert.equal(content, "zip-content");
  });

  it("extracts a real .tar.gz with flatten: false preserving top-level folder", async () => {
    const dir = await makeTempDir();
    const src = path.join(dir, "src");
    await fs.mkdir(path.join(src, "star-forge-v0.14.0"), { recursive: true });
    await fs.writeFile(path.join(src, "star-forge-v0.14.0", "star-forge"), "binary");

    const archive = path.join(dir, "star-forge.tar.gz");
    await execFileAsync("tar", ["-czf", archive, "-C", src, "star-forge-v0.14.0"]);

    const dest = path.join(dir, "out", "linux");
    await extractArchive(archive, dest, { flatten: false });

    const content = await fs.readFile(path.join(dest, "star-forge-v0.14.0", "star-forge"), "utf8");
    assert.equal(content, "binary");
  });

  it("rejects extraction when listing reveals a traversal entry", async () => {
    const dir = await makeTempDir();
    const dest = path.join(dir, "out", "linux");
    let extractCalled = false;

    const fakeExecFile = async (_cmd, args) => {
      if (args[0] === "-tf") {
        return { stdout: "../escape.txt\n" };
      }
      if (args[0] === "-xf") {
        extractCalled = true;
      }
      return { stdout: "" };
    };

    await assert.rejects(
      () => extractArchive(path.join(dir, "bad.tar.gz"), dest, { execFileFn: fakeExecFile }),
      /path traversal/
    );
    assert.equal(extractCalled, false);
  });
});
