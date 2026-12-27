import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadSetup, SetupError } from "./setup/load.ts";
import { runFull, runQuick } from "./run.ts";
import { QUICK_COST_NOTICE, normalizeQuickBaseUrl } from "./checks/quick.ts";
import {
  installUncaughtHandlers,
  resetSecrets,
  serialize,
  writeErr,
  writeOut,
  writeText,
} from "./report/output.ts";

const USAGE = [
  "usage:",
  "  node src/cli.ts full <setup file> [--report file.json]",
  "  node src/cli.ts quick <base url> [--report file.json] --accept-cost",
].join("\n");

interface FullArgs {
  setupFile: string;
  reportFile?: string;
}

interface QuickArgs {
  baseUrl: string;
  reportFile?: string;
  acceptCost: boolean;
}

export function parseQuickArgs(args: string[]): QuickArgs {
  let baseUrl: string | undefined;
  let reportFile: string | undefined;
  let acceptCost = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--report") {
      if (reportFile !== undefined) {
        throw new Error("--report was given more than once");
      }
      const value = args[i + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error("--report needs a file path");
      }
      reportFile = value;
      i++;
      continue;
    }
    if (arg === "--accept-cost") {
      acceptCost = true;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new Error("unknown option");
    }
    if (baseUrl !== undefined) {
      throw new Error("unexpected argument; the token is read from RELAY_TOKEN");
    }
    baseUrl = arg;
  }
  if (baseUrl === undefined) {
    throw new Error("missing base URL");
  }
  return { baseUrl, reportFile, acceptCost };
}

export function parseFullArgs(args: string[]): FullArgs {
  let setupFile: string | undefined;
  let reportFile: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--report") {
      if (reportFile !== undefined) {
        throw new Error("--report was given more than once");
      }
      const value = args[i + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error("--report needs a file path");
      }
      reportFile = value;
      i++;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new Error(`unknown option: ${arg}`);
    }
    if (setupFile !== undefined) {
      throw new Error(`unexpected argument: ${arg}`);
    }
    setupFile = arg;
  }
  if (setupFile === undefined) {
    throw new Error("missing setup file");
  }
  return { setupFile, reportFile };
}

async function mainQuick(args: string[]): Promise<number> {
  writeOut(`${QUICK_COST_NOTICE}\n`);
  let parsed: QuickArgs;
  try {
    parsed = parseQuickArgs(args);
  } catch (err) {
    writeErr(`quick: ${(err as Error).message}\n`);
    return 2;
  }
  if (!parsed.acceptCost) {
    writeErr("quick: pass --accept-cost to allow the requests; nothing was sent\n");
    return 2;
  }
  const token = process.env.RELAY_TOKEN;
  if (token === undefined || token.length === 0) {
    writeErr("quick: RELAY_TOKEN is not set; nothing was sent\n");
    return 2;
  }
  let baseUrl: string;
  try {
    baseUrl = normalizeQuickBaseUrl(parsed.baseUrl);
  } catch (err) {
    writeErr(`quick: ${(err as Error).message}; nothing was sent\n`);
    return 2;
  }
  const result = await runQuick({ baseUrl, token });
  writeOut(result.screen);
  if (parsed.reportFile !== undefined) {
    try {
      writeText(parsed.reportFile, serialize(result.report) + "\n");
    } catch (err) {
      writeErr(`cannot write report: ${(err as Error).message}\n`);
      return 2;
    }
  }
  return result.exitCode;
}

export async function main(argv: string[]): Promise<number> {
  resetSecrets();
  installUncaughtHandlers();
  const command = argv[0];
  if (command === undefined) {
    writeErr(`${USAGE}\n`);
    return 2;
  }
  if (command === "quick") {
    return mainQuick(argv.slice(1));
  }
  if (command !== "full") {
    writeErr(`${USAGE}\n`);
    return 2;
  }
  let args: FullArgs;
  try {
    args = parseFullArgs(argv.slice(1));
  } catch (err) {
    writeErr(`${(err as Error).message}\n${USAGE}\n`);
    return 2;
  }
  let setup;
  try {
    setup = loadSetup(args.setupFile);
  } catch (err) {
    if (err instanceof SetupError) {
      writeErr(`setup error: ${err.message}\n`);
      return 2;
    }
    throw err;
  }
  const result = await runFull({ setup });
  writeOut(result.screen);
  if (args.reportFile !== undefined) {
    try {
      writeText(args.reportFile, serialize(result.report) + "\n");
    } catch (err) {
      writeErr(`cannot write report: ${(err as Error).message}\n`);
      return 2;
    }
  }
  return result.exitCode;
}

const invoked = process.argv[1];
if (invoked !== undefined && import.meta.url === pathToFileURL(resolve(invoked)).href) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      writeErr(`${(err as Error).stack ?? String(err)}\n`);
      process.exitCode = 2;
    },
  );
}
