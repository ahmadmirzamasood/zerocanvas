import { expect, it } from "vitest";
import { agentStatusHint, agentStatusLabel } from "./agent-status.ts";

it("says why an installed agent can't be used and what to do", () => {
  const base = { provider: "grok", installed: true, authenticated: false } as const;
  const signedOut = { ...base, problem: "signed-out" } as const;
  expect(agentStatusLabel(signedOut)).toBe("Sign in");
  expect(agentStatusHint(signedOut)).toContain("grok login");

  const broken = { ...base, problem: "unavailable", error: "Exit code 2." } as const;
  expect(agentStatusLabel(broken)).toBe("Can't start");
  expect(agentStatusHint(broken)).toContain("Exit code 2.");

  const pi = { ...base, provider: "pi", problem: "unsupported" } as const;
  expect(agentStatusLabel(pi)).toBe("Not supported yet");
  expect(agentStatusHint(pi)).not.toContain("terminal");

  const cursor = { ...base, provider: "cursor", installed: false } as const;
  expect(agentStatusLabel(cursor)).toBe("Use Grok Build");
  expect(agentStatusHint(cursor)).toContain("Grok CLI");

  expect(agentStatusLabel({ ...base, authenticated: true })).toBe("Ready");
  expect(agentStatusHint({ ...base, authenticated: true })).toBeNull();
  expect(agentStatusLabel({ ...base, installed: false })).toBe("Not installed");
});
