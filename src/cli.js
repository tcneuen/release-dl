#!/usr/bin/env node
import { parseArgs } from "node:util";
import { loadConfig } from "./config.js";
import { loadState, saveStateAtomic } from "./fs-utils.js";
import { resolveAuthToken } from "./github.js";
import { syncGames } from "./sync.js";

const USAGE = `Usage: node src/cli.js [options]

Downloads all platform assets from the latest GitHub releases of configured
games into OS subfolders, staged outside the output directory and swapped
atomically for safe Syncthing syncing.

Options:
  -c, --config <path>   Path to config file (default: ./games.json)
  -o, --output <dir>    Override outputDir from config
  -g, --game <name>     Sync only the named game (can be repeated)
  -n, --dry-run         Check releases and print planned actions only
  -f, --force           Re-download even if already up to date
  -h, --help            Show this help message
`;

async function main() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        config: { type: "string", short: "c", default: "./games.json" },
        output: { type: "string", short: "o" },
        game: { type: "string", short: "g", multiple: true, default: [] },
        "dry-run": { type: "boolean", short: "n", default: false },
        force: { type: "boolean", short: "f", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
      strict: true,
    }));
  } catch (err) {
    console.error(`Error: ${err.message}\n`);
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }

  if (values.help) {
    console.log(USAGE);
    return;
  }

  let config;
  try {
    config = loadConfig(values.config, { output: values.output });
  } catch (err) {
    console.error(`Configuration error: ${err.message}`);
    process.exitCode = 1;
    return;
  }

  let state;
  try {
    state = await loadState(config.stateFile);
  } catch (err) {
    console.error(`State error: ${err.message}`);
    process.exitCode = 1;
    return;
  }

  const token = await resolveAuthToken();
  if (!token) {
    console.warn(
      "[warn] No GitHub token found (GITHUB_TOKEN, GH_TOKEN, or gh auth token). Private repos will fail and rate limits will be lower."
    );
  }

  let summary;
  try {
    summary = await syncGames({
      config,
      state,
      saveState: (nextState) => saveStateAtomic(config.stateFile, nextState),
      token,
      dryRun: values["dry-run"],
      force: values.force,
      gameFilter: values.game,
    });
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exitCode = 1;
    return;
  }

  const parts = [];
  if (summary.updated.length > 0) parts.push(`${summary.updated.length} updated`);
  if (summary.dryRun.length > 0) parts.push(`${summary.dryRun.length} planned`);
  if (summary.upToDate.length > 0) parts.push(`${summary.upToDate.length} up to date`);
  if (summary.skipped.length > 0) parts.push(`${summary.skipped.length} skipped`);
  if (summary.failed.length > 0) parts.push(`${summary.failed.length} failed`);

  console.log(`\nSummary: ${parts.length > 0 ? parts.join(", ") : "nothing to do"}`);

  if (summary.failed.length > 0) {
    process.exitCode = 1;
  }
}

main();
