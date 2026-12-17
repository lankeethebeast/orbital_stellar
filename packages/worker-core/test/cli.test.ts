import { afterEach, beforeAll, afterAll, describe, it, expect, vi } from "vitest";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createParser, run } from "../src/cli/index.js";

const EXAMPLE = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../schema/examples/xlm-price-oracle.manifest.json",
);

let dir: string;
let invalid: string;
let listDir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "orbital-worker-cli-"));
  invalid = join(dir, "invalid.json");
  // Missing every required field but the id; the trigger class is unknown.
  writeFileSync(invalid, JSON.stringify({ id: "broken", trigger: { class: "interval" } }));
  listDir = join(dir, "manifests");
  mkdirSync(listDir);
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

/**
 * Drive the parser in-process. `exitProcess(false)` keeps a validation
 * failure from killing the test runner, and the callback captures the
 * error and the help/usage text yargs would have printed.
 */
async function parse(args: string[]): Promise<{ output: string; error?: Error }> {
  let error: Error | undefined;
  let output = "";
  await createParser(args)
    .exitProcess(false)
    .parseAsync(args, (err: Error | undefined, _argv: unknown, out: string) => {
      error = err ?? undefined;
      output = out ?? "";
    })
    .catch((err: Error) => {
      error = err;
    });
  return { output, error };
}

describe("orbital-worker cli", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    delete process.env.CLI_TEST_SECRET;
    process.exitCode = undefined;
  });

  it("prints help for every command", async () => {
    for (const command of ["register", "validate", "list", "inspect", "dry-run", "run"]) {
      const { output, error } = await parse([command, "--help"]);
      expect(error).toBeUndefined();
      expect(output).toContain(command);
      expect(output).toContain("--help");
    }
  });

  it("lists every command in the top-level help", async () => {
    const { output } = await parse(["--help"]);
    for (const command of ["register", "validate", "list", "inspect", "dry-run", "run"]) {
      expect(output).toContain(command);
    }
    expect(output).toContain("orbital-worker <command>");
    expect(output).not.toContain("orbital worker");
  });

  it("rejects a raw --secret value", async () => {
    const { error } = await parse(["register", "foo", "--secret", "rawsecret"]);
    // yargs swallows the coerce throw and surfaces the check() message.
    expect(error?.message).toContain("must reference env:VAR or file:PATH");
  });

  it("rejects an env: secret whose variable is unset", async () => {
    delete process.env.UNSET_TEST_VAR;
    const { error } = await parse(["register", "foo", "--secret", "env:UNSET_TEST_VAR"]);
    expect(error?.message).toContain("is not set");
  });

  it("demands a command", async () => {
    const { error } = await parse([]);
    expect(error?.message).toContain("You must specify a command");
  });

  it("registers a worker with parsed options and an environment secret", async () => {
    process.env.CLI_TEST_SECRET = "test-value";
    vi.spyOn(Date, "now").mockReturnValue(1_234);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);

    const { error } = await parse([
      "register",
      "nightly",
      "--schedule",
      "0 2 * * *",
      "--secret",
      "env:CLI_TEST_SECRET",
    ]);

    expect(error).toBeUndefined();
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toEqual({
      command: "register",
      worker: { id: "1234", name: "nightly", schedule: "0 2 * * *" },
      secretProvided: true,
    });
  });

  it("accepts a file-backed secret", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);

    const { error } = await parse(["register", "from-file", "--secret", "file:package.json"]);

    expect(error).toBeUndefined();
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
      command: "register",
      secretProvided: true,
      worker: { name: "from-file", schedule: "*/5 * * * *" },
    });
  });

  it("validates a manifest: ok and exit 0, or each problem and exit 1", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);

    await parse(["validate", EXAMPLE]);
    expect(log.mock.calls.map((c) => c[0])).toEqual(["ok"]);
    expect(process.exitCode).toBeUndefined();

    log.mockClear();
    await parse(["validate", invalid]);
    const lines = log.mock.calls.map((c) => String(c[0]));
    expect(lines[0]).toBe(`${invalid}: invalid manifest`);
    expect(lines.slice(1).length).toBeGreaterThan(1);
    expect(lines).toContainEqual(expect.stringMatching(/^ {2}\/trigger\/class: must be "cron"/));
    expect(process.exitCode).toBe(1);
  });

  it("reports a manifest it cannot read", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const missing = join(dir, "missing.json");

    await parse(["validate", missing]);

    expect(String(log.mock.calls[1]?.[0])).toContain(`cannot read ${missing}`);
    expect(process.exitCode).toBe(1);
  });

  it("inspects the manifest in the file, not invented values", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);

    const { error } = await parse(["inspect", EXAMPLE]);

    expect(error).toBeUndefined();
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toEqual({
      worker: {
        id: "example-org/xlm-price-oracle",
        name: "XLM Price Oracle Updater",
        version: "1.0.0",
        network: "mainnet",
        trigger: { class: "cron", cron: "* * * * *", timezone: "UTC", windowSec: 30 },
        target: {
          contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
          function: "update_price",
          params: [
            { name: "price", type: "u128" },
            { name: "source", type: "symbol" },
          ],
        },
      },
    });
  });

  it("refuses to inspect an invalid manifest", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);

    await parse(["inspect", invalid]);

    expect(String(log.mock.calls[0]?.[0])).toBe(`${invalid}: invalid manifest`);
    expect(process.exitCode).toBe(1);
  });

  it("dry-runs from the manifest: the call and the next fire times, with no network access", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const { error } = await parse([
      "dry-run",
      EXAMPLE,
      "--count",
      "3",
      "--from",
      "2026-12-17T10:00:30Z",
    ]);

    expect(error).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toEqual({
      worker: {
        id: "example-org/xlm-price-oracle",
        name: "XLM Price Oracle Updater",
        network: "mainnet",
      },
      call: {
        contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
        function: "update_price",
        params: [
          { name: "price", type: "u128" },
          { name: "source", type: "symbol" },
        ],
      },
      nextFires: [
        "2026-12-17T10:01:00.000Z",
        "2026-12-17T10:02:00.000Z",
        "2026-12-17T10:03:00.000Z",
      ],
      note: "Dry run: nothing is signed or submitted, and no network is contacted.",
    });
  });

  it("refuses a bad --count or --from for dry-run", async () => {
    expect((await parse(["dry-run", EXAMPLE, "--count", "0"])).error?.message).toContain(
      "--count must be a whole number",
    );
    expect((await parse(["dry-run", EXAMPLE, "--from", "yesterday"])).error?.message).toContain(
      "--from must be an ISO 8601 time",
    );
  });

  it("lists the manifests in a directory and reports the invalid ones", async () => {
    copyFileSync(EXAMPLE, join(listDir, "oracle.manifest.json"));
    copyFileSync(invalid, join(listDir, "broken.json"));
    writeFileSync(join(listDir, "notes.txt"), "not a manifest");
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);

    await parse(["list", "--dir", listDir]);

    const out = JSON.parse(String(log.mock.calls[0]?.[0]));
    expect(out.workers.map((w: { file: string; id: string }) => [w.file, w.id])).toEqual([
      ["oracle.manifest.json", "example-org/xlm-price-oracle"],
    ]);
    expect(out.invalid.map((i: { file: string }) => i.file)).toEqual(["broken.json"]);
    expect(process.exitCode).toBe(1);
  });

  it("requires --dir for list", async () => {
    const { error } = await parse(["list"]);
    expect(error?.message).toContain("dir");
  });

  it("runs the scheduler for the requested number of iterations", async () => {
    vi.useFakeTimers();

    const parsing = createParser(["run", "--interval", "10", "--iterations", "2"])
      .exitProcess(false)
      .parseAsync();
    await vi.advanceTimersByTimeAsync(20);

    await expect(parsing).resolves.toBeDefined();
  });

  it("supports the worker-prefixed invocation", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);

    await run(["worker", "validate", EXAMPLE]);

    expect(log.mock.calls.map((c) => c[0])).toEqual(["ok"]);
  });

  it("never prints an EVM address or an ORB token", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    for (const args of [
      ["inspect", EXAMPLE],
      ["dry-run", EXAMPLE, "--count", "2"],
      ["list", "--dir", listDir],
    ]) {
      await parse(args);
    }
    const printed = log.mock.calls.map((c) => String(c[0])).join("\n");
    expect(printed).not.toMatch(/0x[0-9a-fA-F]{40}/);
    expect(printed).not.toContain("ORB");
  });

  it.each(["register", "validate", "inspect", "dry-run"])(
    "rejects a missing positional argument for %s",
    async (command) => {
      const { error } = await parse([command]);
      expect(error?.message).toContain("Not enough non-option arguments");
    },
  );

  it("rejects unknown options", async () => {
    const { error } = await parse(["list", "--dir", ".", "--unknown-option"]);
    expect(error?.message).toContain("unknown-option");
  });
});
