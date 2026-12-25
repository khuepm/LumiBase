import type { Database } from '@lumibase/database';
import type { ContentWorkflowCaller } from '../../services/content-workflow-caller';
import { ItemService } from '../../services/item-service';

/**
 * A caller of the editorial and release services with no permission limit, for
 * suites about something else than access. Access itself is covered through the
 * real app in `editorial-releases-access.db.integration.test.ts`.
 */
export function unlimitedCaller(db: Database, siteId: string, userId?: string): ContentWorkflowCaller {
  return {
    items: new ItemService({ db, siteId, userId: userId ?? null }),
    principal: userId ? { type: 'user', siteId, userId } : null,
    isEndUser: false,
    isPerson: Boolean(userId),
    email: null,
  };
}
