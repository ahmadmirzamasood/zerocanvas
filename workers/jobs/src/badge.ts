/** "Made with ZeroCanvas" on sites a Free workspace deploys to Vercel. */

const LAYOUTS = ["app/layout.tsx", "src/layouts/Base.astro"];
/** Valid in both JSX and Astro. */
const BADGE = `<a
        href="https://zerocanvas.app"
        target="_blank"
        rel="nofollow noopener"
        style={{
          position: "fixed",
          right: "12px",
          bottom: "12px",
          zIndex: 2147483647,
          padding: "10px 12px",
          borderRadius: "8px",
          background: "#18181b",
          color: "#fff",
          font: "12px/1 system-ui, sans-serif",
          textDecoration: "none",
        }}
      >
        Made with ZeroCanvas
      </a>`;

export function withBadge(code: Record<string, string>): Record<string, string> {
  const path = LAYOUTS.find((p) => code[p]);
  const layout = path && code[path];
  const end = layout ? layout.lastIndexOf("</body>") : -1;
  if (!path || !layout || end < 0) throw new Error("The generated project has no layout");
  return { ...code, [path]: `${layout.slice(0, end)}${BADGE}${layout.slice(end)}` };
}
