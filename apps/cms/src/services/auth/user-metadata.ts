import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { userMetadata, type Database } from '@lumibase/database';
import type { UserMetadata } from '@lumibase/contracts/platform';

/** Serialized size limit of each metadata object. */
export const USER_METADATA_MAX_BYTES = 8_192;

const metadataObject = z
  .record(z.string().min(1).max(128), z.unknown())
  .refine((value) => new TextEncoder().encode(JSON.stringify(value)).length <= USER_METADATA_MAX_BYTES, {
    message: `Metadata must not exceed ${USER_METADATA_MAX_BYTES} bytes.`,
  });

export const userMetadataPatchSchema = z
  .object({ publicMetadata: metadataObject.optional(), privateMetadata: metadataObject.optional() })
  .strict()
  .refine((v) => v.publicMetadata !== undefined || v.privateMetadata !== undefined, {
    message: 'Provide publicMetadata or privateMetadata.',
  });

export type UserMetadataPatch = z.infer<typeof userMetadataPatchSchema>;

/** A user's metadata on one site; two empty objects when none was stored. */
export async function readUserMetadata(db: Database, siteId: string, userId: string): Promise<UserMetadata> {
  const [row] = await db
    .select({ public: userMetadata.publicMetadata, private: userMetadata.privateMetadata })
    .from(userMetadata)
    .where(and(eq(userMetadata.siteId, siteId), eq(userMetadata.userId, userId)))
    .limit(1);
  return { public: row?.public ?? {}, private: row?.private ?? {} };
}

/** The half the user may see. Never selects the private column. */
export async function readPublicMetadata(db: Database, siteId: string, userId: string): Promise<Record<string, unknown>> {
  const [row] = await db
    .select({ public: userMetadata.publicMetadata })
    .from(userMetadata)
    .where(and(eq(userMetadata.siteId, siteId), eq(userMetadata.userId, userId)))
    .limit(1);
  return row?.public ?? {};
}

/** Replace the given halves; an omitted one is left as it is. */
export async function writeUserMetadata(
  db: Database,
  siteId: string,
  userId: string,
  patch: UserMetadataPatch,
): Promise<UserMetadata> {
  const set = {
    ...(patch.publicMetadata ? { publicMetadata: patch.publicMetadata } : {}),
    ...(patch.privateMetadata ? { privateMetadata: patch.privateMetadata } : {}),
  };
  const [row] = await db
    .insert(userMetadata)
    .values({ siteId, userId, ...set })
    .onConflictDoUpdate({ target: [userMetadata.siteId, userMetadata.userId], set: { ...set, updatedAt: new Date() } })
    .returning({ public: userMetadata.publicMetadata, private: userMetadata.privateMetadata });
  return { public: row?.public ?? {}, private: row?.private ?? {} };
}
