import yargs, { type Argv, type CommandModule } from "yargs";
import { hideBin } from "yargs/helpers";
import { pino } from "pino";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  ManifestValidationError,
  parseManifest,
  type ManifestValidationIssue,
  type WorkerManifest,
} from "../manifest.js";
import { nextDue } from "../schedule.js";

const logger = pino({ level: process.env.LOG_LEVEL || "info" });

// ---------- Types -----------

type Worker = {
  id: string;
  name: string;
  schedule: string;
};

/** A manifest file read from disk: the manifest, or why it could not be used. */
type ManifestRead =
  | { ok: true; manifest: WorkerManifest }
  | { ok: false; issues: readonly ManifestValidationIssue[] };

function readManifest(path: string): ManifestRead {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    return {
      ok: false,
      issues: [{ path: "/", message: `cannot read ${path}: ${(err as Error).message}` }],
    };
  }
  try {
    return { ok: true, manifest: parseManifest(text) };
  } catch (err) {
    if (err instanceof ManifestValidationError) return { ok: false, issues: err.issues };
    throw err;
  }
}

function printIssues(file: string, issues: readonly ManifestValidationIssue[]): void {
  console.log(`${file}: invalid manifest`);
  for (const issue of issues) console.log(`  ${issue.path}: ${issue.message}`);
}

/** What `inspect` and `list` show of a manifest: who it is, when it fires, what it calls. */
function summary(m: WorkerManifest) {
  return {
    id: m.id,
    name: m.name,
    version: m.version,
    network: m.network,
    trigger: {
      class: m.trigger.class,
      cron: m.trigger.cron,
      timezone: m.trigger.timezone,
      ...(m.trigger.windowSec !== undefined ? { windowSec: m.trigger.windowSec } : {}),
    },
    target: {
      contractId: m.target.contractId,
      function: m.target.function,
      params: (m.target.params ?? []).map((p) => ({ name: p.name, type: p.type })),
    },
  };
}

// ---------- Secret policy -----------

type SecretSource = {
  env?: string;
  file?: string;
};

function parseSecret(value: string): SecretSource {
  if (value.startsWith("env:")) return { env: value.slice(4) };
  if (value.startsWith("file:")) return { file: value.slice(5) };
  throw new Error("--secret must be of the form env:VAR_NAME or file:PATH");
}

function resolveSecret(secret: SecretSource | undefined): string | undefined {
  if (!secret) return undefined;
  if (secret.env) {
    const value = process.env[secret.env];
    if (!value) throw new Error(`Environment variable ${secret.env} is not set`);
    return value;
  }
  if (secret.file) {
    const value = readFileSync(secret.file, "utf8").trim();
    return value;
  }
  throw new Error("Secret source must specify env or file");
}

function validateSecret(secret: SecretSource | undefined): boolean {
  if (!secret) return true;
  if (secret.env || secret.file) return true;
  throw new Error("Secret must reference env:VAR or file:PATH, not a raw value");
}

// ---------- Command handlers -----------

async function handleRegister(argv: any) {
  const secret = resolveSecret(argv.secret);
  const worker: Worker = {
    id: `${Date.now()}`,
    name: argv.name,
    schedule: argv.schedule,
  };
  console.log(JSON.stringify({ command: "register", worker, secretProvided: !!secret }, null, 2));
}

async function handleValidate(argv: any) {
  const read = readManifest(argv.manifest);
  if (read.ok) {
    console.log("ok");
    return;
  }
  printIssues(argv.manifest, read.issues);
  process.exitCode = 1;
}

async function handleList(argv: any) {
  const dir: string = argv.dir;
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort();
  const workers = [];
  const invalid = [];
  for (const name of files) {
    const read = readManifest(join(dir, name));
    if (read.ok) workers.push({ file: name, ...summary(read.manifest) });
    else invalid.push({ file: name, issues: read.issues });
  }
  console.log(JSON.stringify({ dir, workers, invalid }, null, 2));
  if (invalid.length > 0) process.exitCode = 1;
}

async function handleInspect(argv: any) {
  const read = readManifest(argv.manifest);
  if (!read.ok) {
    printIssues(argv.manifest, read.issues);
    process.exitCode = 1;
    return;
  }
  console.log(JSON.stringify({ worker: summary(read.manifest) }, null, 2));
}

async function handleDryRun(argv: any) {
  const read = readManifest(argv.manifest);
  if (!read.ok) {
    printIssues(argv.manifest, read.issues);
    process.exitCode = 1;
    return;
  }
  // The builder's check refuses these too; repeated here so the handler never computes with them.
  const count = argv.count as number;
  if (!Number.isInteger(count) || count < 1 || count > 1000) {
    throw new Error("--count must be a whole number from 1 to 1000");
  }
  if (argv.from !== undefined && Number.isNaN(Date.parse(argv.from))) {
    throw new Error("--from must be an ISO 8601 time");
  }
  const m = read.manifest;
  const schedule = {
    type: "cron" as const,
    expression: m.trigger.cron,
    timezone: m.trigger.timezone,
  };
  const nextFires: string[] = [];
  let after = argv.from ? new Date(argv.from) : new Date();
  for (let i = 0; i < count; i++) {
    after = nextDue(schedule, after);
    nextFires.push(after.toISOString());
  }
  console.log(
    JSON.stringify(
      {
        worker: { id: m.id, name: m.name, network: m.network },
        call: {
          contractId: m.target.contractId,
          function: m.target.function,
          params: (m.target.params ?? []).map((p) => ({ name: p.name, type: p.type })),
        },
        nextFires,
        note: "Dry run: nothing is signed or submitted, and no network is contacted.",
      },
      null,
      2,
    ),
  );
}

async function handleRun(argv: any) {
  const intervalMs = argv.interval as number;
  const iterations = argv.iterations as number;
  logger.info({ intervalMs, iterations }, "starting scheduler loop");
  let count = 0;
  await new Promise<void>((resolve) => {
    const timer = setInterval(() => {
      count++;
      logger.info({ iteration: count, status: "tick" }, "scheduler tick");
      if (count >= iterations) {
        clearInterval(timer);
        resolve();
      }
    }, intervalMs);
  });
  logger.info("scheduler loop stopped");
}

// ---------- Command modules -----------

const registerCommand: CommandModule = {
  command: "register <name>",
  describe: "Register a new worker",
  builder: (yargs) => {
    return yargs
      .positional("name", { type: "string", demandOption: true })
      .option("schedule", {
        type: "string",
        alias: "s",
        describe: "Cron schedule for the worker",
        default: "*/5 * * * *",
      })
      .option("secret", {
        type: "string",
        alias: "S",
        describe: "Secret source (env:VAR_NAME or file:PATH)",
        coerce: parseSecret,
      })
      .check((argv) => validateSecret(argv.secret));
  },
  handler: handleRegister,
};

const manifestPositional = (yargs: Argv) =>
  yargs.positional("manifest", {
    type: "string",
    demandOption: true,
    describe: "Path to a worker manifest JSON file",
  });

const validateCommand: CommandModule = {
  command: "validate <manifest>",
  describe: "Check a worker manifest; prints ok or each problem, exits 0 or 1",
  builder: manifestPositional,
  handler: handleValidate,
};

const listCommand: CommandModule = {
  command: "list",
  describe: "List the worker manifests in a directory",
  builder: (yargs) =>
    yargs.option("dir", {
      type: "string",
      demandOption: true,
      describe: "Directory of worker manifest JSON files",
    }),
  handler: handleList,
};

const inspectCommand: CommandModule = {
  command: "inspect <manifest>",
  describe: "Summarise a worker manifest: id, name, network, trigger and target",
  builder: manifestPositional,
  handler: handleInspect,
};

const dryRunCommand: CommandModule = {
  command: "dry-run <manifest>",
  describe:
    "Show the call a worker would make and its next fire times; nothing is signed or submitted",
  builder: (yargs) =>
    manifestPositional(yargs)
      .option("count", {
        type: "number",
        default: 5,
        describe: "How many upcoming fire times to show",
      })
      .option("from", {
        type: "string",
        describe: "Compute fire times after this ISO 8601 time instead of now",
      })
      .check((argv) => {
        const count = argv.count as number;
        if (!Number.isInteger(count) || count < 1 || count > 1000) {
          throw new Error("--count must be a whole number from 1 to 1000");
        }
        if (argv.from !== undefined && Number.isNaN(Date.parse(argv.from as string))) {
          throw new Error("--from must be an ISO 8601 time");
        }
        return true;
      }),
  handler: handleDryRun,
};

const runCommand: CommandModule = {
  command: "run",
  describe: "Run the scheduler loop in the foreground",
  builder: (yargs) => {
    return yargs
      .option("interval", {
        type: "number",
        describe: "Scheduler interval in milliseconds",
        default: 1000,
      })
      .option("iterations", {
        type: "number",
        describe: "Number of iterations before stopping (useful for testing)",
        default: Number.POSITIVE_INFINITY,
      });
  },
  handler: handleRun,
};

// ---------- Parser -----------

export function createParser(args?: string[]): Argv {
  return yargs(args ?? hideBin(process.argv))
    .scriptName("orbital-worker")
    .usage("$0 <command> [options]")
    .command(registerCommand)
    .command(validateCommand)
    .command(listCommand)
    .command(inspectCommand)
    .command(dryRunCommand)
    .command(runCommand)
    .demandCommand(1, "You must specify a command")
    .strict()
    .help()
    .version(false)
    .wrap(null);
}

export async function run(argv: string[]): Promise<void> {
  // Support both `orbital worker <cmd>` and `orbital-worker <cmd>`.
  if (argv[0] === "worker") {
    argv = argv.slice(1);
  }
  await createParser(argv).parseAsync();
}
