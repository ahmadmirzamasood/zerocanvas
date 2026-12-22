/**
 * Image export of a page or one layer (PRD F22, F29 "Export", ARCHITECTURE "Image export"). The editor asks for a
 * page at one breakpoint, format and scale; the server checks the plan's largest scale before
 * any rendering starts.
 */
import { z } from "zod";

export const EXPORT_FORMATS = ["png", "jpeg", "webp"] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];
/** Scales the UI offers; the plan decides which are allowed (`imageExportMaxScale`). */
export const EXPORT_SCALES = [1, 2, 3, 4] as const;

export const imageExportInput = z.strictObject({
  pageId: z.string().min(1).max(100),
  /** One layer instead of the whole page. */
  nodeId: z.string().min(1).max(100).optional(),
  breakpoint: z.enum(["desktop", "tablet", "mobile"]),
  format: z.enum(EXPORT_FORMATS),
  scale: z.number().int().min(1).max(4),
  /** JPEG and WebP only. */
  quality: z.number().int().min(1).max(100).default(90),
});
export type ImageExportInput = z.infer<typeof imageExportInput>;

/** What the signed-in workspace may export. */
export const imageExportLimitsDto = z.strictObject({ maxScale: z.number().int().positive() });
export type ImageExportLimitsDto = z.infer<typeof imageExportLimitsDto>;

/** The largest width or height browsers encode reliably, in image pixels. */
export const EXPORT_MAX_PIXELS = 16_000;
