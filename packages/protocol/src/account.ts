/** Account deletion and data export (P10-5). */
import { z } from "zod";

/** The signed-in user's email address, typed again to confirm. */
export const deleteAccountInput = z.strictObject({ confirm: z.string().max(320) });
export type DeleteAccountInput = z.infer<typeof deleteAccountInput>;
