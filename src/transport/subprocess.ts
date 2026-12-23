// Subprocess transport: runs the local `claude -p` CLI (Anthropic Max plan).
// No API key, no metered charge — costUsd is always 0, flagged subprocess:true so
// dashboards can split free (Max) from paid (API). Token counts still come back
// from the CLI's JSON so usage is tracked even when cost is zero.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "../env.js";
import type { TransportRequest, SubprocessResponse } from "./types.js";

/** The subset of `claude -p --output-format json` output we read. The CLI emits
 *  more fields; we only need the result text + token usage. */
interface ClaudeCliJson {
  result?: string;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
  };
}

/** Pure parser for the `claude -p --output-format json` stdout. Exported so it
 *  can be unit-tested without spawning the binary. costUsd is pinned to 0. */
export function parseClaudeCliJson(raw: string): SubprocessResponse {
  let parsed: ClaudeCliJson;
  try {
    parsed = JSON.parse(raw) as ClaudeCliJson;
  } catch {
    throw new Error(
      `subprocessTransport: could not parse claude -p JSON output: ${raw.slice(0, 200)}`,
    );
  }
  const u = parsed.usage ?? {};
  return {
    text: parsed.result ?? "",
    inputTokens: u.input_tokens ?? 0,
    outputTokens: u.output_tokens ?? 0,
    cacheReadTokens: u.cache_read_input_tokens ?? 0,
    cacheCreationTokens: u.cache_creation_input_tokens ?? 0,
    costUsd: 0,
    subprocess: true,
  };
}

/** `claude -p` is a whole agent, and the prompt may be a stranger's text. These flags
 *  reduce it to a plain model call. Every one is load-bearing:
 *   - `--tools ""`            no built-in tools
 *   - `--strict-mcp-config`   no MCP servers from the machine
 *   - `--setting-sources ""`  no user/project settings, hooks or CLAUDE.md
 *   - `--restricted`          file access confined to the working directory. Tools off is
 *     NOT enough: the CLI itself expands `@/some/file` in the prompt and sends the
 *     contents (measured on CLI 2.1.355 against a local fake API). Hence the empty cwd below.
 *   - `--disable-slash-commands`, `--no-session-persistence`  no skills, nothing on disk
 *  A CLI too old to know a flag exits non-zero, so the call fails instead of running open. */
const LOCKDOWN_FLAGS = [
  "--tools", "",
  "--strict-mcp-config",
  "--setting-sources", "",
  "--restricted",
  "--disable-slash-commands",
  "--no-session-persistence",
] as const;

/** The only variables the CLI inherits: finding itself, its Max-plan login, locale and
 *  network plumbing. An allowlist, so a secret added to the app later stays out.
 *  ANTHROPIC_API_KEY is left out on purpose: with it the CLI bills the API while this
 *  transport books $0. */
const ENV_ALLOWLIST = [
  "PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE",
  "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
  "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE",
] as const;

/** argv for a locked-down `claude -p` call. Exported for tests. */
export function claudeCliArgs(model: string, systemPrompt?: string): string[] {
  const cmd = ["claude", "-p", "--output-format", "json", "--model", model, ...LOCKDOWN_FLAGS];
  if (systemPrompt) cmd.push("--system-prompt", systemPrompt);
  return cmd;
}

/** The minimal environment for the CLI. Exported for tests. */
export function claudeCliEnv(source: Record<string, string | undefined> = env()): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of ENV_ALLOWLIST) {
    const value = source[name];
    if (value !== undefined) out[name] = value;
  }
  return out;
}

export async function subprocessTransport(
  req: TransportRequest,
): Promise<SubprocessResponse> {
  if (!req.subprocess) {
    throw new Error("subprocessTransport: req.subprocess is required for subprocess transport");
  }
  const { prompt, systemPrompt } = req.subprocess;
  const cmd = claudeCliArgs(req.spec.model, systemPrompt);

  // A fresh empty directory per call: `--restricted` confines file access to it.
  const cwd = await mkdtemp(join(tmpdir(), "ai-sdk-claude-"));
  try {
    // Prompt goes in on stdin as a Blob (no argv length limit, no manual FileSink).
    const proc = (() => {
      try {
        return Bun.spawn(cmd, {
          cwd,
          env: claudeCliEnv(),
          stdin: new Blob([prompt]),
          stdout: "pipe",
          stderr: "pipe",
        });
      } catch (err) {
        throw new Error(
          `subprocessTransport: failed to spawn 'claude' — is the CLI installed and on PATH? (${String(err)})`,
        );
      }
    })();

    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    if (exitCode !== 0) {
      throw new Error(
        `subprocessTransport: claude -p exited ${exitCode}: ${stderr.slice(0, 300) || stdout.slice(0, 300)}`,
      );
    }

    return parseClaudeCliJson(stdout);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
