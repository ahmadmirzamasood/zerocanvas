/**
 * Browser Rendering (`BROWSER` binding) behind the `Shooter` interface, through
 * `@cloudflare/puppeteer` (the binding's screenshot quick action isn't simulated locally).
 * Scripts are off (the frame is static markup) and requests are refused unless they are inline
 * data, the project's own images (`opts.image`) or Google Fonts, so a page can't make the
 * browser call out.
 */
import { Buffer } from "node:buffer";
import puppeteer from "@cloudflare/puppeteer";
import { isGoogleFontUrl } from "@zerocanvas/integrations";
import { SCREENSHOT_MAX_HEIGHT, type Shooter } from "./screenshot.ts";

export function browserShooter(binding: BrowserRun): Shooter {
  return async (html, { width, nodeId, scale = 1, type = "png", quality, maxHeight, image }) => {
    const browser = await puppeteer.launch(
      binding as unknown as Parameters<typeof puppeteer.launch>[0],
    );
    try {
      const page = await browser.newPage();
      await page.setJavaScriptEnabled(false);
      await page.setRequestInterception(true);
      page.on("request", (req) => {
        const url = req.url();
        if (url.startsWith("data:") || url === "about:blank") return void req.continue();
        if (image && isGoogleFontUrl(url)) return void req.continue();
        void (image?.(url) ?? Promise.resolve(null))
          .catch(() => null)
          .then((file) =>
            file
              ? req.respond({ contentType: file.mime, body: Buffer.from(file.bytes) })
              : req.abort(),
          )
          // The page may already be closed.
          .catch(() => {});
      });
      await page.setViewport({ width, height: 800, deviceScaleFactor: scale });
      await page.setContent(html, { waitUntil: "load", timeout: 30_000 });
      // Font files are requested after layout.
      if (image) await page.waitForNetworkIdle({ idleTime: 300, timeout: 15_000 });
      const format = { type, ...(type === "png" ? {} : { quality }) };
      if (nodeId) {
        const el = await page.$(`[data-zc-node="${nodeId.replace(/[^A-Za-z0-9_-]/g, "")}"]`);
        const box = await el?.boundingBox();
        if (el && box && box.height <= (maxHeight ?? Number.POSITIVE_INFINITY))
          return new Uint8Array(await el.screenshot(format));
        if (maxHeight) return null;
      }
      const height = (await page.evaluate("document.documentElement.scrollHeight")) as number;
      if (maxHeight && height > maxHeight) return null;
      return new Uint8Array(
        await page.screenshot({
          ...format,
          clip: {
            x: 0,
            y: 0,
            width,
            height: Math.min(Math.max(height, 1), maxHeight ?? SCREENSHOT_MAX_HEIGHT),
          },
        }),
      );
    } finally {
      await browser.close();
    }
  };
}
