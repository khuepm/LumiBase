import type { LocaleReadOptions } from "../types";

/** `locale` / `fallback` query parameters of a read (#1164 LM6). */
export function appendLocale(qs: URLSearchParams, options: LocaleReadOptions): void {
  if (!options.locale) return;
  qs.set("locale", options.locale);
  if (options.fallback === false) qs.set("fallback", "false");
  else if (Array.isArray(options.fallback)) qs.set("fallback", options.fallback.join(","));
  if (options.translations === "approved") qs.set("translations", "approved");
}
