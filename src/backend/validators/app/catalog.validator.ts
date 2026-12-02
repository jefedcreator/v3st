import { z } from "zod";

export const stockListQuerySchema = z
  .object({
    q: z.string().max(40).optional(),
    watchlist: z.enum(["true"]).optional(),
  })
  .strict();
export type StockListQuerySchema = z.infer<typeof stockListQuerySchema>;

export const chartQuerySchema = z
  .object({
    range: z.enum(["1D", "1W", "1M", "3M", "1Y", "ALL"]).default("1D"),
  })
  .strict();
export type ChartQuerySchema = z.infer<typeof chartQuerySchema>;

// The share card lives under the stocks [id] segment but takes a company slug,
// not a row id.
export const stockCardPathSchema = z
  .object({
    id: z.string().max(120).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  })
  .strict();
export type StockCardPathSchema = z.infer<typeof stockCardPathSchema>;

export const stockCardQuerySchema = chartQuerySchema.extend({
  // The legacy alias `twitter` stays: it is baked into URLs crawlers cached.
  format: z.enum(["landscape", "twitter"]).optional(),
});
export type StockCardQuerySchema = z.infer<typeof stockCardQuerySchema>;
