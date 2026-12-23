import { z } from "zod";
import { isSecretRef } from "../../../secrets/catalog.js";

/** The user posts endpoint does not take a smaller page. */
export const MIN_PAGE_SIZE = 5;

export const handle = z
  .string()
  .trim()
  .transform((value) => value.replace(/^@/, ""))
  .pipe(z.string().regex(/^[A-Za-z0-9_]{1,15}$/, "must be an X handle such as @example"));
const secretRef = z
  .string()
  .refine(isSecretRef, "must be a reference: op://vault/item/field, vault:name or env:NAME, not the value itself");

export const settingsSchema = z
  .strictObject({
    accounts: z.array(handle).max(50).default([]),
    homeTimeline: z.boolean().default(false),
    /** App-only access: enough for named public accounts. */
    bearerToken: secretRef.optional(),
    /** Your own account's keys (OAuth 1.0a), needed for the home timeline. */
    user: z
      .strictObject({
        apiKey: secretRef,
        apiKeySecret: secretRef,
        accessToken: secretRef,
        accessTokenSecret: secretRef,
      })
      .optional(),
    everyMinutes: z.number().int().min(1).max(1_440).default(15),
    includeReplies: z.boolean().default(false),
    includeReposts: z.boolean().default(false),
    maxPostsPerDay: z.number().int().min(MIN_PAGE_SIZE).max(100_000).default(300),
  })
  .superRefine((value, ctx) => {
    if (value.accounts.length === 0 && !value.homeTimeline)
      ctx.addIssue("list accounts to follow, or set homeTimeline to true");
    if (value.homeTimeline && !value.user) ctx.addIssue("homeTimeline needs the four keys under user");
    if (!value.bearerToken && !value.user) ctx.addIssue("set bearerToken, or the four keys under user");
  });
export type XSettings = z.infer<typeof settingsSchema>;
