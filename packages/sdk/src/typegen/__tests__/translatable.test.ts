import { describe, expect, it } from "vitest";

import { generateOpenApi, generateTypes, generateZod } from "../index";
import { fieldShape, isTranslatable } from "../shared";
import type { TypegenField, TypegenManifest } from "../types";

/** The `translatable` flag decides the wire shape, whatever the interface (#1164 LM4). */

const field = (name: string, type: string, extra: Partial<TypegenField> = {}): TypegenField => ({
  name,
  type,
  required: false,
  nullable: true,
  ...extra,
});

const manifest: TypegenManifest = {
  version: 2,
  site: "site_1",
  collections: [
    {
      name: "posts",
      primaryKey: "id",
      primaryKeyField: "id",
      primaryKeyType: "nanoid",
      fields: [
        field("id", "string", { required: true, nullable: false, primaryKey: true, system: true }),
        field("title", "string", { interface: "input", translatable: true }),
        field("body", "richtext", { interface: "richtext", translatable: true }),
        field("meta", "json", { interface: "input-code", translatable: true }),
        field("cover", "file", { interface: "file", translatable: true }),
        field("legacy", "json", { interface: "translatable-text" }),
        field("plain", "string", { interface: "input" }),
      ],
      relations: [],
    },
  ],
} as TypegenManifest;

describe("typegen — translatable fields", () => {
  it("classifies by the flag, and by the interface only for manifests that predate it", () => {
    expect(isTranslatable({ translatable: true, interface: "input" })).toBe(true);
    expect(isTranslatable({ interface: "translatable-text" })).toBe(true);
    expect(isTranslatable({ interface: "input" })).toBe(false);
    expect(fieldShape(field("a", "string", { translatable: true }))).toEqual({ kind: "localized", value: "string" });
    expect(fieldShape(field("a", "richtext", { translatable: true }))).toEqual({ kind: "localized", value: "richtext" });
    expect(fieldShape(field("a", "json", { translatable: true }))).toEqual({ kind: "localized", value: "json" });
    expect(fieldShape(field("a", "json", { interface: "translatable-text" }))).toEqual({ kind: "localized", value: "string" });
    // A translatable file field is a map of file ids, not a file id.
    expect(fieldShape(field("a", "file", { interface: "file", translatable: true }))).toEqual({ kind: "localized", value: "string" });
    expect(fieldShape(field("a", "string", { interface: "input" }))).toEqual({ kind: "scalar" });
  });

  it("TypeScript: a map of the type of one language", () => {
    const out = generateTypes(manifest);
    expect(out).toMatch(/title\?: Partial<Record<Locale, string>> \| null/);
    expect(out).toMatch(/body\?: Partial<Record<Locale, RichTextDocument>> \| null/);
    expect(out).toMatch(/meta\?: Partial<Record<Locale, unknown>> \| null/);
    expect(out).toMatch(/cover\?: Partial<Record<Locale, string>> \| null/);
    expect(out).toMatch(/legacy\?: Partial<Record<Locale, string>> \| null/);
    expect(out).toMatch(/plain\?: string \| null/);
  });

  it("Zod and OpenAPI wrap the value the same way", () => {
    const zod = generateZod(manifest);
    expect(zod).toMatch(/title: z\.record\(z\.string\(\), z\.string\(\)\)/);
    expect(zod).toMatch(/body: z\.record\(z\.string\(\), z\.unknown\(\)\)/);
    const openapi = JSON.stringify(generateOpenApi(manifest));
    expect(openapi).toContain('"title":{"type":["object","null"]');
  });
});

describe("typegen — flat types for a read with locale (#1164 LM6)", () => {
  it("emits <Collection>Localized with one value per translatable field", () => {
    const out = generateTypes(manifest);
    expect(out).toContain('export type PostsLocalized = Omit<Posts, "title" | "body" | "meta" | "cover" | "legacy"> & {');
    expect(out).toMatch(/PostsLocalized = [^}]*title\?: string \| null;/s);
    expect(out).toMatch(/PostsLocalized = [^}]*body\?: RichTextDocument \| null;/s);
    expect(out).toMatch(/PostsLocalized = [^}]*meta\?: unknown;/s);
    expect(out).toContain("export interface LumibaseLocalizedCollections {\n  posts: PostsLocalized;\n}");
  });

  it("emits nothing extra when no field is translatable", () => {
    const plain = { ...manifest, collections: [{ ...manifest.collections[0]!, fields: [manifest.collections[0]!.fields[0]!, field("plain", "string")] }] } as TypegenManifest;
    const out = generateTypes(plain);
    expect(out).not.toContain("Localized");
  });
});
