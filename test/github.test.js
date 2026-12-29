import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { downloadAsset, fetchLatestRelease, resolveAuthToken } from "../src/github.js";

const tempDirs = [];

async function makeTempDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gr-gh-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("resolveAuthToken", () => {
  it("prefers GITHUB_TOKEN over GH_TOKEN over gh CLI", async () => {
    let ghCalled = false;
    const execFileFn = async () => {
      ghCalled = true;
      return { stdout: "cli-token\n" };
    };

    assert.equal(
      await resolveAuthToken({ env: { GITHUB_TOKEN: "gh-env", GH_TOKEN: "gh-alt" }, execFileFn }),
      "gh-env"
    );
    assert.equal(await resolveAuthToken({ env: { GH_TOKEN: "gh-alt" }, execFileFn }), "gh-alt");
    assert.equal(ghCalled, false);

    assert.equal(await resolveAuthToken({ env: {}, execFileFn }), "cli-token");
    assert.equal(ghCalled, true);
  });

  it("returns null when no env token and gh CLI fails", async () => {
    const execFileFn = async () => {
      throw new Error("not installed");
    };
    assert.equal(await resolveAuthToken({ env: {}, execFileFn }), null);
  });
});

describe("fetchLatestRelease", () => {
  it("handles 304 Not Modified and forwards If-None-Match", async () => {
    let receivedHeaders;
    const fetchFn = async (_url, opts) => {
      receivedHeaders = opts.headers;
      return new Response(null, { status: 304, headers: { etag: '"abc123"' } });
    };

    const result = await fetchLatestRelease("owner/repo", {
      etag: '"abc123"',
      token: "secret-tok",
      fetchFn,
    });
    assert.equal(result.notModified, true);
    assert.equal(result.etag, '"abc123"');
    assert.equal(receivedHeaders["If-None-Match"], '"abc123"');
    assert.equal(receivedHeaders.Authorization, "Bearer secret-tok");
  });

  it("selects first non-draft release when prerelease is true", async () => {
    let requestedUrl;
    const fetchFn = async (url) => {
      requestedUrl = url;
      return new Response(
        JSON.stringify([
          { id: 1, tag_name: "v2.0-draft", draft: true, prerelease: true },
          { id: 2, tag_name: "v1.9-rc1", draft: false, prerelease: true, assets: [] },
        ]),
        { status: 200, headers: { etag: '"e2"' } }
      );
    };

    const result = await fetchLatestRelease("owner/repo", { prerelease: true, fetchFn });
    assert.match(requestedUrl, /\/releases\?per_page=10$/);
    assert.equal(result.release.tag_name, "v1.9-rc1");
    assert.equal(result.etag, '"e2"');
  });

  it("reports clear errors on 404 and rate-limit 403", async () => {
    await assert.rejects(
      () =>
        fetchLatestRelease("owner/missing", {
          fetchFn: async () => new Response("nope", { status: 404 }),
        }),
      /HTTP 404/
    );

    await assert.rejects(
      () =>
        fetchLatestRelease("owner/limited", {
          fetchFn: async () =>
            new Response("rate limited", {
              status: 403,
              headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1893456000" },
            }),
        }),
      /rate limit exceeded/
    );
  });
});

describe("downloadAsset", () => {
  it("uses asset.url with Authorization on API origin and strips Authorization on cross-origin redirect", async () => {
    const dir = await makeTempDir();
    const dest = path.join(dir, "game.zip");
    const payload = Buffer.from("hello-private-release");
    const sha256 = crypto.createHash("sha256").update(payload).digest("hex");
    const calls = [];

    const fetchFn = async (url, opts) => {
      calls.push({ url, headers: opts.headers, redirect: opts.redirect });
      if (url === "https://api.github.com/repos/org/game/releases/assets/42") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://objects.githubusercontent.com/bucket/game.zip" },
        });
      }
      return new Response(payload, {
        status: 200,
        headers: { "content-length": String(payload.length) },
      });
    };

    const result = await downloadAsset(
      {
        id: 42,
        name: "game.zip",
        url: "https://api.github.com/repos/org/game/releases/assets/42",
        browser_download_url: "https://github.com/org/game/releases/download/v1/game.zip",
        size: payload.length,
        digest: `sha256:${sha256}`,
      },
      dest,
      { token: "super-secret-token", fetchFn }
    );

    assert.equal(calls.length, 2);
    assert.equal(calls[0].redirect, "manual");
    assert.equal(calls[0].headers.Accept, "application/octet-stream");
    assert.equal(calls[0].headers.Authorization, "Bearer super-secret-token");
    assert.equal(calls[1].headers.Authorization, undefined);
    assert.equal(result.bytes, payload.length);
    assert.equal(result.sha256, sha256);
    assert.deepEqual(await fs.readFile(dest), payload);
  });

  it("deletes partial file on Content-Length mismatch or sha256 digest mismatch", async () => {
    const dir = await makeTempDir();
    const dest = path.join(dir, "bad.zip");

    await assert.rejects(
      () =>
        downloadAsset(
          {
            id: 1,
            name: "bad.zip",
            browser_download_url: "https://example.com/bad.zip",
          },
          dest,
          {
            fetchFn: async () =>
              new Response(Buffer.from("abc"), {
                status: 200,
                headers: { "content-length": "99" },
              }),
          }
        ),
      /Size mismatch/
    );
    await assert.rejects(() => fs.access(dest));

    await assert.rejects(
      () =>
        downloadAsset(
          {
            id: 2,
            name: "bad.zip",
            browser_download_url: "https://example.com/bad.zip",
            digest: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
          },
          dest,
          {
            fetchFn: async () => new Response(Buffer.from("abc"), { status: 200 }),
          }
        ),
      /SHA-256 checksum mismatch/
    );
    await assert.rejects(() => fs.access(dest));
  });
});
