import { z } from "zod";

export const httpUrl = z.string().trim().pipe(z.url({ protocol: /^https?$/ }));

export function safeHttpUrl(value: string | null | undefined): string | null {
  const result = httpUrl.safeParse(value);
  return result.success ? result.data : null;
}
