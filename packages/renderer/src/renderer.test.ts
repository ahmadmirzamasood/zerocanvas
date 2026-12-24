import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { type ProjectDocument, parseDocument } from "@zerocanvas/model";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  cascadeFor,
  DEFAULT_SANS,
  fontSlug,
  frameStylesheet,
  frameStylesheets,
  parseTokens,
} from "./css.ts";
import { renderFrame, toReact } from "./react.ts";
import { buildPageTree, type RChild, type RElement } from "./tree.ts";

const root = join(import.meta.dirname, "..", "..", "..", "fixtures", "compiler");
type Output = {
  css: Record<string, { desktop: string; tablet?: string; mobile?: string }>;
  spans: { node: string; path: string; start: number; end: number }[];
  assets: { assetId: string; path: string }[];
};

const fixtures = readdirSync(root)
  .sort()
  .map((name) => {
    const dir = join(root, name);
    const doc = parseDocument(JSON.parse(readFileSync(join(dir, "input.json"), "utf8")));
    const exp = join(dir, "expected", "nextjs");
    const output = JSON.parse(readFileSync(join(exp, "output.json"), "utf8")) as Output;
    const file = (p: string) => readFileSync(join(exp, "files", p), "utf8");
    return { name, doc, output, file };
  });

function pageFile(path: string) {
  return path === "/" ? "app/page.tsx" : `app${path}/page.tsx`;
}

/** Layer id → tag, in document order, as the renderer draws it. */
function rendered(
  el: RChild,
  isInline: (instanceId: string) => boolean,
  out: [string, string][] = [],
  inline = false,
): [string, string][] {
  if (typeof el === "string") return out;
  // Inline instances (instances with per-layer overrides) are spanned by component layer id.
  const id = el.attrs["data-zc-node"] ?? (inline ? el.attrs["data-zc-c"] : undefined);
  if (typeof id === "string") out.push([id, el.tag]);
  const node = el.attrs["data-zc-node"];
  const inner = inline || (typeof node === "string" && isInline(node));
  for (const c of el.children) rendered(c, isInline, out, inner);
  return out;
}

const COMPONENT_TAG = /^[A-Z]/;

describe("renderer element tree matches the compiler (all goldens, Next.js)", () => {
  for (const { name, doc, output, file } of fixtures) {
    it(name, () => {
      for (const page of doc.pages) {
        const path = pageFile(page.path);
        const source = file(path);
        // The compiler's spans: every layer element in that page file, in order.
        const expected = output.spans
          .filter((s) => s.path === path)
          .map((s) => {
            const tag = /^<([A-Za-z][\w.]*)/.exec(source.slice(s.start, s.end))?.[1] ?? "?";
            return [s.node, tag] as [string, string];
          });
        const tree = buildPageTree(doc, page.id, {
          assetUrl: (id) =>
            output.assets.find((a) => a.assetId === id)?.path.replace(/^public/, "") ?? null,
        });
        expect(tree).not.toBeNull();
        const got = rendered(tree as RElement, (id) => {
          const n = doc.nodes[id];
          return n?.type === "instance" && Object.keys(n.overrides.nodes).length > 0;
        });
        expect(got.map(([id]) => id)).toEqual(expected.map(([id]) => id));
        for (const [i, [id, tag]] of expected.entries()) {
          if (COMPONENT_TAG.test(tag) && tag !== "Link" && tag !== "Image") continue;
          const want = tag === "Link" ? "a" : tag === "Image" ? "img" : tag;
          expect([id, got[i]?.[1]]).toEqual([id, want]);
        }
      }
    });
  }
});

describe("frame stylesheet", () => {
  const landing = fixtures.find((f) => f.name === "template-landing");
  const variables = fixtures.find((f) => f.name === "variables");

  it("cascades desktop → tablet → mobile, skipping removed breakpoints", () => {
    const doc = landing?.doc as ProjectDocument;
    expect(cascadeFor(doc, "desktop")).toEqual(["desktop"]);
    expect(cascadeFor(doc, "mobile")).toEqual(["desktop", "tablet", "mobile"]);
    const noTablet = { ...doc, breakpoints: { desktop: { width: 1200 }, mobile: { width: 390 } } };
    expect(cascadeFor(noTablet, "mobile")).toEqual(["desktop", "mobile"]);
  });

  it("emits each layer's declarations in cascade order, scoped to the frame", () => {
    const { doc, output } = landing as (typeof fixtures)[number];
    const sheet = frameStylesheet(doc, output, "mobile");
    const id = Object.entries(output.css).find(([, c]) => c.mobile)?.[0] as string;
    const desktopAt = sheet.indexOf(
      `[data-zc-frame="mobile"] .zc-n-${id}{${output.css[id]?.desktop}}`,
    );
    const mobileAt = sheet.indexOf(
      `[data-zc-frame="mobile"] .zc-n-${id}{${output.css[id]?.mobile}}`,
    );
    expect(desktopAt).toBeGreaterThan(0);
    expect(mobileAt).toBeGreaterThan(desktopAt);
    expect(frameStylesheet(doc, output, "desktop")).not.toContain(output.css[id]?.mobile);
  });

  it("takes variable values per breakpoint from the compiler's tokens.css", () => {
    const { doc, file } = variables as (typeof fixtures)[number];
    const tokens = parseTokens(doc, file("app/tokens.css"));
    expect(tokens.desktop).toContain("--brand-accent: #ec221f;");
    expect(tokens.tablet).toContain("--brand-accent: #d11d1a;");
    expect(tokens.mobile).toContain("--brand-accent: #b01815;");
    const noTablet = { ...doc, breakpoints: { desktop: { width: 1200 }, mobile: { width: 390 } } };
    expect(
      parseTokens(
        noTablet,
        ":root {\n  --a: 1px;\n}\n@media (width < 1200px) {\n  :root {\n    --a: 2px;\n  }\n}",
      ),
    ).toEqual({
      desktop: "--a: 1px;",
      mobile: "--a: 2px;",
    });
  });

  it("uses Tailwind's default sans stack, like the generated site", () => {
    const theme = readFileSync(
      createRequire(import.meta.url).resolve("tailwindcss/theme.css"),
      "utf8",
    );
    const stack = /--font-sans:\s*([^;]+);/.exec(theme)?.[1]?.replace(/\s+/g, " ").trim();
    expect(DEFAULT_SANS).toBe(stack);
  });

  it("names the compiled document's fonts, also ones the drawn document doesn't use yet", () => {
    const { doc, output } = variables as (typeof fixtures)[number];
    expect(frameStylesheet(doc, output, "desktop")).not.toContain("--zc-font-lora");
    expect(frameStylesheet(doc, { ...output, fonts: ["Lora"] }, "desktop")).toContain(
      '--zc-font-lora: "Lora";',
    );
  });

  it("slugs font families like the compiler", () => {
    expect(fontSlug("Playfair Display")).toBe("playfair-display");
    expect(fontSlug("IBM Plex Sans")).toBe("ibm-plex-sans");
    expect(fontSlug("!!")).toBe("custom");
  });
});

describe("a live layer's own stylesheet (P11-30)", () => {
  it("moves only plain layers' rules, keeping every rule and its order", () => {
    let moved = 0;
    for (const { doc, output } of fixtures)
      for (const breakpoint of cascadeFor(doc, "mobile")) {
        const full = frameStylesheet(doc, output, breakpoint).split("\n");
        const all = new Set(Object.keys(doc.nodes));
        const { sheet, tokens, live } = frameStylesheets(doc, output, breakpoint, all);
        const own = live ? live.split("\n") : [];
        moved += own.length;
        expect(`${sheet}\n${tokens}`.split("\n")).toEqual(
          full.filter((rule) => !own.includes(rule)),
        );
        expect(own).toEqual(full.filter((rule) => own.includes(rule)));
        for (const rule of own) {
          const id = /^\[data-zc-frame="\w+"\] \.zc-n-([\w-]+)\{/.exec(rule)?.[1] ?? "";
          expect(doc.nodes[id]?.type).not.toBe("instance");
        }
      }
    expect(moved).toBeGreaterThan(0);
  });

  it("leaves an instance's rules where its component's can follow them", () => {
    const withInstance = fixtures.find(({ doc, output }) =>
      Object.values(doc.nodes).some((n) => n.type === "instance" && output.css[n.id]?.desktop),
    ) as (typeof fixtures)[number];
    const { doc, output } = withInstance;
    const ids = Object.values(doc.nodes).flatMap((n) => (n.type === "instance" ? [n.id] : []));
    expect(frameStylesheets(doc, output, "tablet", new Set(ids))).toEqual(
      frameStylesheets(doc, output, "tablet", new Set()),
    );
  });

  it("changes only the tokens when a variable's value changes", () => {
    const { doc, output, file } = fixtures.find(
      (f) => f.name === "variables",
    ) as (typeof fixtures)[number];
    const tokens = file("app/tokens.css");
    const of = (css: string) =>
      frameStylesheets(doc, { ...output, tokens: css }, "tablet", new Set());
    const before = of(tokens);
    const after = of(tokens.replaceAll("#d11d1a", "#123456"));
    expect(after.sheet).toBe(before.sheet);
    expect(after.tokens).toBe(before.tokens.replaceAll("#d11d1a", "#123456"));
    expect(after.tokens).not.toBe(before.tokens);
  });

  it("changes only the live sheet when that layer's style changes", () => {
    const { doc, output } = fixtures.find(
      (f) => f.name === "template-landing",
    ) as (typeof fixtures)[number];
    const id = doc.pages[0]?.root as string;
    const css = { ...output.css, [id]: { desktop: "border-radius:24px" } };
    const before = frameStylesheets(doc, output, "desktop", new Set([id]));
    const after = frameStylesheets(doc, { ...output, css }, "desktop", new Set([id]));
    expect(after.sheet).toBe(before.sheet);
    expect(after.live).toBe(`[data-zc-frame="desktop"] .zc-n-${id}{border-radius:24px}`);
  });
});

/**
 * Browsers look class rules up by name, but try every attribute rule on every element that has
 * the attribute: with 300 layers a new variable value took 38 ms to restyle, 12 ms by class.
 */
describe("layer rules are found by class (P11-31)", () => {
  it("selects no layer by attribute, and gives every layer the classes its rules use", () => {
    const elements = (el: RChild): Exclude<RChild, string>[] =>
      typeof el === "string" ? [] : [el, ...el.children.flatMap(elements)];
    let instances = 0;
    for (const { doc, output } of fixtures) {
      expect(frameStylesheet(doc, output, "mobile")).not.toMatch(/\[data-zc-(?:node|c)\b/);
      for (const page of doc.pages) {
        const tree = buildPageTree(doc, page.id, { animationClass: () => "zc-anim" });
        for (const { attrs } of tree ? elements(tree) : []) {
          const { "data-zc-node": node, "data-zc-c": layer } = attrs;
          if (node === undefined && layer === undefined) continue;
          if (node !== undefined && layer !== undefined) instances++;
          const classes = String(attrs.className).split(" ");
          if (node !== undefined) expect(classes).toContain(`zc-n-${node}`);
          if (layer !== undefined) expect(classes).toContain(`zc-c-${layer}`);
          expect(classes).toContain("zc-anim");
        }
      }
    }
    expect(instances).toBeGreaterThan(0);
  });
});

describe("React output", () => {
  it("renders a frame with its width, stylesheet and layer ids", () => {
    const { doc, output } = fixtures.find(
      (f) => f.name === "template-landing",
    ) as (typeof fixtures)[number];
    const page = doc.pages[0];
    const html = renderToStaticMarkup(
      renderFrame({
        doc,
        output,
        pageId: page?.id ?? "",
        breakpoint: "tablet",
      }) as React.ReactElement,
    );
    expect(html).toMatch(/^<div data-zc-frame="tablet" lang="en" style="width:810px"><style>/);
    expect(html).toContain(`data-zc-node="${page?.root}"`);
    expect(html).toContain("Launch something people love");
  });
});

describe("crop focal point (P4B-10)", () => {
  it("lets a wrapped cropped image take the wrapper's object-position, like the compiler", () => {
    const { doc, output, file } = fixtures.find(
      (f) => f.name === "images",
    ) as (typeof fixtures)[number];
    const page = doc.pages[0];
    const tree = buildPageTree(doc, page?.id ?? "", {
      assetUrl: (id) =>
        output.assets.find((a) => a.assetId === id)?.path.replace(/^public/, "") ?? null,
    });
    const html = renderToStaticMarkup(toReact(tree as RElement) as React.ReactElement);
    const inner = (name: string) => {
      const id = Object.values(doc.nodes).find((n) => n.name === name)?.id;
      return new RegExp(`data-zc-node="${id}"[^>]*><img [^>]*style="([^"]*)"`).exec(html)?.[1];
    };
    expect(inner("Focal figure")).toContain("object-fit:cover;object-position:inherit");
    expect(inner("Figure")).toContain("object-position:inherit");
    expect(inner("Picture")).not.toContain("object-position");
    // The compiler puts the same `object-[inherit]` on the inner image.
    expect(file("app/page.tsx")).toContain('className="size-full object-cover object-[inherit]"');
  });
});
