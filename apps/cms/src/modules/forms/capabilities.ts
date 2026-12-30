import type { Context } from 'hono';
import type { KeyProvider } from '@lumibase/runtime';
import type { AppEnv } from '../../env';
import { challengeConfig } from './challenge';
import type { FormCapabilities } from './service';

export async function hasEncryption(keys: KeyProvider | undefined): Promise<boolean> {
  if (!keys) return false;
  try {
    return Boolean((await keys.getActiveKey()).key);
  } catch {
    return false;
  }
}

export async function formCapabilities(c: Context<AppEnv>): Promise<FormCapabilities> {
  return { encryption: await hasEncryption(c.get('runtime')?.keys), challenge: challengeConfig(c.env) !== null };
}
