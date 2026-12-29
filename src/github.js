import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";

const defaultExecFile = promisify(execFile);
const DEFAULT_API_BASE = "https://api.github.com";
const USER_AGENT = "release-dl";
const MAX_REDIRECTS = 5;

function sanitizeErrorMessage(message, token) {
  if (!token) return message;
  return String(message).replaceAll(token, "[REDACTED]");
}

function buildApiHeaders({ token, etag, accept = "application/vnd.github+json" }) {
  const headers = {
    Accept: accept,
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": USER_AGENT,
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (etag) {
    headers["If-None-Match"] = etag;
  }
  return headers;
}

function formatRateLimitDetail(headers) {
  if (!headers) return "";
  const remaining = headers.get("x-ratelimit-remaining");
  if (remaining !== "0") return "";
  const reset = headers.get("x-ratelimit-reset");
  if (!reset) return " (rate limit exceeded)";
  const resetSeconds = Number(reset);
  if (!Number.isFinite(resetSeconds)) return " (rate limit exceeded)";
  return ` (rate limit exceeded; resets at ${new Date(resetSeconds * 1000).toISOString()})`;
}

export async function resolveAuthToken({ env = process.env, execFileFn = defaultExecFile } = {}) {
  const envToken = (env.GITHUB_TOKEN || env.GH_TOKEN || "").trim();
  if (envToken) {
    return envToken;
  }

  try {
    const { stdout } = await execFileFn("gh", ["auth", "token"], { timeout: 5000 });
    const cliToken = String(stdout ?? "").trim();
    return cliToken || null;
  } catch {
    return null;
  }
}

export async function fetchLatestRelease(
  repo,
  { prerelease = false, etag, token, fetchFn = fetch, apiBase = DEFAULT_API_BASE } = {}
) {
  const base = apiBase.replace(/\/+$/, "");
  const url = prerelease
    ? `${base}/repos/${repo}/releases?per_page=10`
    : `${base}/repos/${repo}/releases/latest`;

  let response;
  try {
    response = await fetchFn(url, {
      headers: buildApiHeaders({ token, etag }),
    });
  } catch (err) {
    throw new Error(
      `Network error fetching releases for ${repo}: ${sanitizeErrorMessage(err.message, token)}`
    );
  }

  const responseEtag = response.headers?.get("etag") ?? etag ?? null;

  if (response.status === 304) {
    return { notModified: true, etag: responseEtag };
  }

  if (!response.ok) {
    if (response.status === 404) {
      throw new Error(
        `No published release found for ${repo} (HTTP 404). Check the repo name, access permissions, or set "prerelease": true.`
      );
    }
    if (response.status === 401) {
      throw new Error(`Authentication failed for ${repo} (HTTP 401). Check your GitHub token.`);
    }
    if (response.status === 403 || response.status === 429) {
      const rateDetail = formatRateLimitDetail(response.headers);
      throw new Error(`Access denied for ${repo} (HTTP ${response.status})${rateDetail}.`);
    }
    throw new Error(`GitHub API error for ${repo}: HTTP ${response.status} ${response.statusText || ""}`.trim());
  }

  const data = await response.json();
  let release;
  if (prerelease) {
    if (!Array.isArray(data)) {
      throw new Error(`Unexpected GitHub API response for ${repo}: expected release array.`);
    }
    release = data.find((item) => item && item.draft !== true);
    if (!release) {
      throw new Error(`No non-draft release found for ${repo}.`);
    }
  } else {
    release = data;
  }

  return {
    notModified: false,
    etag: responseEtag,
    release,
  };
}

async function fetchWithSafeRedirects(initialUrl, { token, apiOrigin, accept, fetchFn }) {
  let currentUrl = initialUrl;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const parsedUrl = new URL(currentUrl);
    const headers = {
      Accept: accept,
      "User-Agent": USER_AGENT,
    };

    if (token && parsedUrl.origin === apiOrigin) {
      headers.Authorization = `Bearer ${token}`;
      headers["X-GitHub-Api-Version"] = "2022-11-28";
    }

    const response = await fetchFn(currentUrl, {
      headers,
      redirect: "manual",
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers?.get("location");
      if (!location) {
        throw new Error(`Redirect response (HTTP ${response.status}) missing Location header.`);
      }
      if (hop === MAX_REDIRECTS) {
        throw new Error(`Exceeded maximum redirect limit (${MAX_REDIRECTS}).`);
      }
      currentUrl = new URL(location, currentUrl).href;
      continue;
    }

    return response;
  }

  throw new Error(`Exceeded maximum redirect limit (${MAX_REDIRECTS}).`);
}

export async function downloadAsset(
  asset,
  destPath,
  { token, fetchFn = fetch, apiBase = DEFAULT_API_BASE } = {}
) {
  const apiOrigin = new URL(apiBase).origin;
  const downloadUrl = token && asset.url ? asset.url : asset.browser_download_url;
  if (!downloadUrl) {
    throw new Error(`Asset "${asset.name}" is missing a download URL.`);
  }

  const accept = token && asset.url ? "application/octet-stream" : "*/*";
  await fsp.mkdir(path.dirname(destPath), { recursive: true });

  try {
    const response = await fetchWithSafeRedirects(downloadUrl, {
      token,
      apiOrigin,
      accept,
      fetchFn,
    });

    if (!response.ok) {
      const rateDetail = formatRateLimitDetail(response.headers);
      throw new Error(
        `Failed to download "${asset.name}": HTTP ${response.status}${rateDetail}.`
      );
    }

    if (!response.body) {
      throw new Error(`Failed to download "${asset.name}": empty response body.`);
    }

    const contentLengthHeader = response.headers?.get("content-length");
    const expectedContentLength =
      contentLengthHeader !== null && contentLengthHeader !== undefined && contentLengthHeader !== ""
        ? Number(contentLengthHeader)
        : null;

    const hash = crypto.createHash("sha256");
    let bytesWritten = 0;

    const nodeStream = Readable.fromWeb(response.body);
    const fileStream = fs.createWriteStream(destPath);

    await new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        nodeStream.destroy();
        fileStream.destroy();
        reject(err);
      };

      nodeStream.on("data", (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytesWritten += buf.length;
        hash.update(buf);
      });
      nodeStream.on("error", fail);
      fileStream.on("error", fail);
      fileStream.on("finish", () => {
        if (settled) return;
        settled = true;
        resolve();
      });

      nodeStream.pipe(fileStream);
    });

    if (
      expectedContentLength !== null &&
      Number.isFinite(expectedContentLength) &&
      bytesWritten !== expectedContentLength
    ) {
      throw new Error(
        `Size mismatch for "${asset.name}": received ${bytesWritten} bytes, Content-Length was ${expectedContentLength}.`
      );
    }

    if (typeof asset.size === "number" && asset.size > 0 && bytesWritten !== asset.size) {
      throw new Error(
        `Size mismatch for "${asset.name}": received ${bytesWritten} bytes, expected ${asset.size}.`
      );
    }

    const actualSha256 = hash.digest("hex");
    if (typeof asset.digest === "string" && asset.digest.toLowerCase().startsWith("sha256:")) {
      const expectedSha256 = asset.digest.slice(7).trim().toLowerCase();
      if (expectedSha256 && actualSha256 !== expectedSha256) {
        throw new Error(
          `SHA-256 checksum mismatch for "${asset.name}": expected ${expectedSha256}, got ${actualSha256}.`
        );
      }
    }

    return { bytes: bytesWritten, sha256: actualSha256 };
  } catch (err) {
    await fsp.rm(destPath, { force: true });
    throw new Error(sanitizeErrorMessage(err.message, token));
  }
}
