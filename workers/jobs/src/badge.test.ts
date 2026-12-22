import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { withBadge } from "./badge.ts";

const golden = (framework: string, path: string) =>
  readFileSync(
    new URL(
      `../../../fixtures/compiler/animations/expected/${framework}/files/${path}`,
      import.meta.url,
    ),
    "utf8",
  );

it("adds the badge to the layout every page uses, in both frameworks", () => {
  for (const [framework, path] of [
    ["nextjs", "app/layout.tsx"],
    ["astro", "src/layouts/Base.astro"],
  ] as const) {
    const code = { [path]: golden(framework, path), other: "</body>" };
    const out = withBadge(code);
    expect(out[path]).toMatch(/Made with ZeroCanvas\s*<\/a><\/body>/);
    expect(out.other).toBe("</body>");
  }
  expect(() => withBadge({ "package.json": "{}" })).toThrow();
});
