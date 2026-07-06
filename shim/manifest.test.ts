/**
 * Contract test: validate openclaw.plugin.json manifest fields.
 *
 * Constitution IV (Protocol Compliance): the manifest MUST declare
 * id, contracts.tools, activation, and configSchema per the
 * building-plugins specification.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));

function loadJson(name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(here, name), "utf-8"));
}

describe("openclaw.plugin.json", () => {
  it("has required manifest fields", () => {
    const m = loadJson("openclaw.plugin.json") as Record<string, unknown>;
    expect(m.id).toBe("openclaw-llm-verifier");
    expect(m.name).toBeTruthy();
    expect(m.description).toBeTruthy();
  });

  it("declares score and select tools in contracts", () => {
    const m = loadJson("openclaw.plugin.json") as {
      contracts: { tools: string[] };
    };
    expect(m.contracts.tools).toContain("score");
    expect(m.contracts.tools).toContain("select");
  });

  it("has activation and configSchema", () => {
    const m = loadJson("openclaw.plugin.json") as {
      activation: Record<string, unknown>;
      configSchema: Record<string, unknown>;
    };
    expect(m.activation).toBeDefined();
    expect(m.configSchema).toBeDefined();
    expect(m.configSchema.type).toBe("object");
  });
});

describe("package.json", () => {
  it("declares openclaw compat and build metadata", () => {
    const p = loadJson("package.json") as {
      type: string;
      openclaw: {
        extensions: string[];
        compat: { pluginApi: string };
        build: { openclawVersion: string };
      };
    };
    expect(p.type).toBe("module");
    expect(p.openclaw.extensions.length).toBeGreaterThan(0);
    expect(p.openclaw.compat.pluginApi).toBeTruthy();
    expect(p.openclaw.build.openclawVersion).toBeTruthy();
  });
});
