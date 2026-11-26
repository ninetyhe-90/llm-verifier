import { readFileSync } from "node:fs";

/** Package version, read from the shipped package.json (single source). */
export function packageVersion(): string {
  try {
    const raw = readFileSync(new URL("../package.json", import.meta.url), "utf-8");
    return (JSON.parse(raw) as { version?: string }).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export const PACKAGE_NAME = "llm-verifier";
