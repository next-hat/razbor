import { spawn } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

import { safeGitOptions } from "@harness/src/git.js";
import { textPrefix } from "@harness/src/tools/text.js";

const argument = z
  .string()
  .max(16384)
  .refine((value) => !value.includes("\0"));

export const execArguments = z
  .object({
    argv: z
      .array(argument)
      .min(1)
      .max(256)
      .refine((argv) => !!argv[0]),
    cwd: argument.nullish(),
    timeoutMs: z.number().int().min(1).max(300000).nullish(),
    maxOutputBytes: z.number().int().min(1).max(1000000).nullish(),
  })
  .strict();

const execOptionsSchema = z
  .object({
    // Only the trusted caller supplies env; nothing is inherited implicitly.
    env: z.record(z.string(), z.string().optional()).default({}),
    timeoutMs: z.number().int().min(1).max(300000).default(120000),
    maxOutputBytes: z.number().int().min(1).max(1000000).default(32768),
  })
  .strict();

export type ExecOptions = z.input<typeof execOptionsSchema>;

/** Describe a pre-execution failure using only fixed labels suitable for persisted logs. */
export function execFailureReason(error: unknown): string {
  if (error instanceof z.ZodError) {
    const fields = Object.keys(execArguments.shape).filter((field) =>
      error.issues.some((issue) => issue.path[0] === field),
    );
    return fields.length
      ? `Invalid exec arguments (${fields.join(", ")})`
      : "Invalid exec arguments";
  }
  if (error instanceof Error) {
    if (error.message.startsWith("Command could not start ("))
      return error.message === "Command could not start (ENOENT)"
        ? "Executable unavailable"
        : "Command could not start";
    if (
      error.message === "cwd must stay inside the review repository" ||
      error.message === "cwd must be a directory" ||
      (error as NodeJS.ErrnoException).code === "ENOENT"
    )
      return "Working directory unavailable or outside the checkout";
  }
  return "Could not prepare command";
}

/** Identify Git invocations by executable name, including a caller-supplied path. */
export function isGitCommand(executable: unknown) {
  return typeof executable === "string" && path.basename(executable) === "git";
}

/** Return the absolute search directories used for child commands, with the POSIX default when none are configured. */
export function execSearchPath(configured?: string) {
  return (
    (configured ?? "")
      .split(path.delimiter)
      .filter((entry) => path.isAbsolute(entry))
      .join(path.delimiter) || "/usr/bin:/bin"
  );
}

/**
 * Runs argv without a shell from a repository-confined directory using only
 * caller-approved environment variables. Caps time and combined output, kills child
 * processes on completion or cancellation, and reports exit metadata.
 */
export async function executeCommand(
  repository: string,
  input: unknown,
  options: ExecOptions = {},
  signal?: AbortSignal,
) {
  const args = execArguments.parse(input);
  const policy = execOptionsSchema.parse(options);
  signal?.throwIfAborted();
  const root = await realpath(repository);
  const cwd = await realpath(path.resolve(root, args.cwd ?? "."));
  const relative = path.relative(root, cwd);
  if (
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  )
    throw new Error("cwd must stay inside the review repository");
  if (!(await stat(cwd)).isDirectory())
    throw new Error("cwd must be a directory");
  signal?.throwIfAborted();
  const timeoutMs = Math.min(
    args.timeoutMs ?? policy.timeoutMs,
    policy.timeoutMs,
  );
  const maxOutputBytes = Math.min(
    args.maxOutputBytes ?? policy.maxOutputBytes,
    policy.maxOutputBytes,
  );
  // Explicit Git exploration uses the same no-hooks/no-protocol policy as source reads.
  // Arbitrary test/build programs remain confined by the job container, not argv filtering.
  const isGit = isGitCommand(args.argv[0]);
  const argv = isGit
    ? [args.argv[0], ...safeGitOptions, ...args.argv.slice(1)]
    : args.argv;
  const env = { ...policy.env };
  // Relative PATH entries would let the reviewed checkout shadow installed utilities.
  if (env.PATH !== undefined) env.PATH = execSearchPath(env.PATH);
  if (isGit)
    Object.assign(env, {
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_LFS_SKIP_SMUDGE: "1",
      GIT_OPTIONAL_LOCKS: "0",
    });
  const started = performance.now();
  return new Promise<{
    ok: boolean;
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    cancelled: boolean;
    truncated: boolean;
    durationMs: number;
    cwd: string;
    timeoutMs: number;
    maxOutputBytes: number;
  }>((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), {
      cwd,
      env,
      shell: false,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [],
      stderr: Buffer[] = [];
    let captured = 0,
      truncated = false,
      timedOut = false,
      cancelled = false;
    /**
     * Copies output within the shared stdout/stderr byte budget and records whether any
     * incoming bytes were discarded.
     */
    const capture = (chunks: Buffer[], chunk: Buffer) => {
      const length = Math.min(chunk.length, maxOutputBytes - captured);
      if (length) chunks.push(Buffer.from(chunk.subarray(0, length)));
      captured += length;
      truncated ||= length < chunk.length;
    };
    /**
     * Kills the detached process group where supported, tolerating already-exited
     * children and falling back to the direct child when needed.
     */
    const kill = () => {
      if (!child.pid) return;
      try {
        if (process.platform === "win32") child.kill("SIGKILL");
        else process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH")
          child.kill("SIGKILL");
      }
    };
    /**
     * Marks the result as cancelled and terminates the command and its process group.
     */
    const cancel = () => {
      cancelled = true;
      kill();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    /**
     * Releases the command deadline timer and abort listener when spawning fails or the
     * process closes.
     */
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
    };
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    child.stdout.on("data", (chunk: Buffer) => capture(stdout, chunk));
    child.stderr.on("data", (chunk: Buffer) => capture(stderr, chunk));
    child.once("error", (error: NodeJS.ErrnoException) => {
      cleanup();
      reject(
        new Error(`Command could not start (${error.code ?? "spawn failed"})`),
      );
    });
    // A background child may retain output pipes after the command leader exits.
    // Kill its process group now so completion does not wait for the full deadline.
    child.once("exit", kill);
    child.once("close", (exitCode, exitSignal) => {
      cleanup();
      // Also remove background children that inherited neither output pipe.
      kill();
      const out = new TextDecoder("utf-8", { ignoreBOM: true }).decode(
        Buffer.concat(stdout),
        {
          stream: truncated,
        },
      );
      const err = new TextDecoder("utf-8", { ignoreBOM: true }).decode(
        Buffer.concat(stderr),
        {
          stream: truncated,
        },
      );
      const boundedOut = textPrefix(out, maxOutputBytes);
      const boundedErr = textPrefix(
        err,
        maxOutputBytes - Buffer.byteLength(boundedOut),
      );
      resolve({
        ok: exitCode === 0 && !timedOut && !cancelled,
        exitCode,
        signal: exitSignal,
        stdout: boundedOut,
        stderr: boundedErr,
        timedOut,
        cancelled,
        truncated: truncated || boundedOut !== out || boundedErr !== err,
        durationMs: Math.round(performance.now() - started),
        cwd,
        timeoutMs,
        maxOutputBytes,
      });
    });
  });
}
