// The commands and options in docs/claude-code.md's text for Claude Code exist in agent-fab --help.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";

const root = resolve(import.meta.dirname, "..");
const doc = readFileSync(resolve(root, "docs", "claude-code.md"), "utf8");
const bin = resolve(root, "bin", "agent-fab.ts");

interface HelpSurface {
  commands: Set<string>;
  flags: Set<string>;
}

function helpSurface(help: string): HelpSurface {
  const commands = new Set<string>();
  const flags = new Set<string>();
  for (const line of help.split("\n")) {
    const match = line.match(/^\s*agent-fab\s+([a-z][\w-]*(?:\|[a-z][\w-]*)*)\b/);
    if (match) for (const name of match[1]!.split("|")) commands.add(name);
  }
  for (const match of help.matchAll(/(?:^|[\s,|(])(--?[a-z][\w-]*)/gm)) flags.add(match[1]!);
  return { commands, flags };
}

/** The fenced block that is meant to be copied into CLAUDE.md */
function claudeMdText(markdown: string): string {
  const match = markdown.match(/^````markdown\n([\s\S]*?)^````[ \t]*$/m);
  assert.ok(match, "docs/claude-code.md has a CLAUDE.md text block");
  return match[1]!;
}

/** The JSON permissions example */
function permissions(markdown: string): { allow: string[]; ask: string[] } {
  for (const match of markdown.matchAll(/```json\n([\s\S]*?)```/g)) {
    const parsed = JSON.parse(match[1]!) as { permissions?: { allow?: string[]; ask?: string[] } };
    if (parsed.permissions) return { allow: parsed.permissions.allow ?? [], ask: parsed.permissions.ask ?? [] };
  }
  assert.fail("docs/claude-code.md has a permission rules example in JSON");
}

function assertCommandOrFlag(word: string, surface: HelpSurface, where: string): void {
  if (word.startsWith("-")) assert.ok(surface.flags.has(word), `${where} names ${word}, but agent-fab --help does not`);
  else assert.ok(surface.commands.has(word), `${where} names agent-fab ${word}, but agent-fab --help does not`);
}

describe("Claude Code docs", () => {
  const help = spawnSync(process.execPath, [bin, "--help"], { cwd: root, encoding: "utf8" });
  assert.equal(help.status, 0, help.stderr);
  const surface = helpSurface(help.stdout);
  const text = claudeMdText(doc);

  it("has a CLAUDE.md text whose commands and options exist in agent-fab --help", () => {
    const codeSpans = [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);
    let calls = 0;
    for (const span of codeSpans) {
      if (span.startsWith("agent-fab ")) {
        calls++;
        for (const token of span.split(/\s+/).slice(1)) {
          if (token.startsWith("-")) assertCommandOrFlag(token, surface, `CLAUDE.md text (${span})`);
        }
        assertCommandOrFlag(span.split(/\s+/)[1]!, surface, "CLAUDE.md text");
      } else if (/^--?[a-z][\w-]*$/.test(span)) {
        assertCommandOrFlag(span, surface, `CLAUDE.md text (${span})`);
      }
    }
    assert.ok(calls > 0, "the CLAUDE.md text names agent-fab commands");
  });

  it("has permission rules whose agent-fab commands and options exist in agent-fab --help", () => {
    const { allow, ask } = permissions(doc);
    assert.ok(allow.length > 0 && ask.length > 0, "the example lets some commands through and asks for others");
    for (const rule of [...allow, ...ask]) {
      const match = rule.match(/^Bash\((agent-fab(?:[^)]*))\)$/);
      assert.ok(match, `a rule for agent-fab: ${rule}`);
      const words = match[1]!.split(/\s+/).slice(1).filter((word) => word !== "*");
      for (const word of words) assertCommandOrFlag(word, surface, `permission rule ${rule}`);
    }
  });
});
