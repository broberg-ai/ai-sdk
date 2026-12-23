import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseClaudeCliJson, subprocessTransport } from "./subprocess.js";

test("parseClaudeCliJson extracts text + token usage, pins costUsd 0 + subprocess true", () => {
  const raw = JSON.stringify({
    type: "result",
    subtype: "success",
    result: "hello from claude",
    usage: {
      input_tokens: 120,
      output_tokens: 45,
      cache_creation_input_tokens: 10,
      cache_read_input_tokens: 200,
    },
    total_cost_usd: 0.0123, // CLI reports it; we deliberately ignore — Max plan is free to us
  });
  const r = parseClaudeCliJson(raw);
  expect(r.text).toBe("hello from claude");
  expect(r.inputTokens).toBe(120);
  expect(r.outputTokens).toBe(45);
  expect(r.cacheCreationTokens).toBe(10);
  expect(r.cacheReadTokens).toBe(200);
  expect(r.costUsd).toBe(0);
  expect(r.subprocess).toBe(true);
});

test("parseClaudeCliJson tolerates missing usage", () => {
  const r = parseClaudeCliJson(JSON.stringify({ result: "x" }));
  expect(r.inputTokens).toBe(0);
  expect(r.outputTokens).toBe(0);
  expect(r.costUsd).toBe(0);
});

test("parseClaudeCliJson throws on non-JSON output", () => {
  expect(() => parseClaudeCliJson("not json at all")).toThrow(/could not parse/);
});

// The prompt may be a stranger's text, so the CLI must start as a bare model call.
// Runs the real transport against a fake `claude` that records how it was started.
test("claude -p starts without tools, MCP, settings, the app's directory or its secrets", async () => {
  const bin = mkdtempSync(join(tmpdir(), "fake-claude-"));
  const saved = { PATH: process.env.PATH, KEY: process.env.ANTHROPIC_API_KEY, SECRET: process.env.APP_TEST_SECRET };
  try {
    writeFileSync(
      join(bin, "claude"),
      `#!/bin/sh
d='${bin}'
for a in "$@"; do printf '%s\\n' "$a"; done > "$d/args"
env > "$d/env"; pwd > "$d/cwd"; ls -A > "$d/ls"; cat > "$d/stdin"
printf '{"result":"ok","usage":{"input_tokens":1,"output_tokens":1}}'
`,
    );
    chmodSync(join(bin, "claude"), 0o755);
    process.env.PATH = `${bin}:${saved.PATH}`;
    process.env.ANTHROPIC_API_KEY = "sk-test-not-real";
    process.env.APP_TEST_SECRET = "app-secret";

    const r = await subprocessTransport({
      spec: { provider: "anthropic", model: "some-model", transport: "subprocess" },
      subprocess: { prompt: "hello", systemPrompt: "SYS" },
    });
    expect(r.text).toBe("ok");

    const read = (f: string) => readFileSync(join(bin, f), "utf8");
    const args = read("args").split("\n").slice(0, -1);
    const valueOf = (flag: string) => args[args.indexOf(flag) + 1];
    for (const flag of ["--tools", "--strict-mcp-config", "--setting-sources", "--restricted", "--disable-slash-commands", "--no-session-persistence"]) {
      expect(args).toContain(flag);
    }
    expect(valueOf("--tools")).toBe("");
    expect(valueOf("--setting-sources")).toBe("");
    expect(valueOf("--model")).toBe("some-model");
    expect(valueOf("--system-prompt")).toBe("SYS");
    expect(read("stdin")).toBe("hello");

    expect(read("env")).not.toContain("app-secret");
    expect(read("env")).not.toContain("ANTHROPIC_API_KEY");
    expect(read("env")).toContain("HOME=");

    const cwd = read("cwd").trim();
    expect(cwd).not.toBe(process.cwd());
    expect(read("ls")).toBe(""); // empty
    expect(existsSync(cwd)).toBe(false); // and removed afterwards
  } finally {
    for (const [name, value] of [["PATH", saved.PATH], ["ANTHROPIC_API_KEY", saved.KEY], ["APP_TEST_SECRET", saved.SECRET]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(bin, { recursive: true, force: true });
  }
});
