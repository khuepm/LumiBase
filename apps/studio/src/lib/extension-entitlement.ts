import type { ExtensionEntitlementState } from '@lumibase/extension-sdk';
import { getApiClient } from '@/lib/api';

/**
 * Studio host service behind `getUiEntitlement()` (#664): the entitlement of
 * an installed extension on the ACTIVE site. The API client always sends the
 * active site, and the CMS answers only for that site, so a UI extension can
 * never read another site's entitlement. Errors propagate; the SDK turns them
 * into "not entitled".
 */
export async function fetchExtensionEntitlement(extension: string): Promise<ExtensionEntitlementState> {
  const { data } = await getApiClient().extensions.entitlement(extension);
  return data as unknown as ExtensionEntitlementState;
}
