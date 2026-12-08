import { checkpointCoEdit, getCoEditState, postCoEditUpdate, resetCoEdit } from '@lumibase/sdk';
import { getApiClient } from '@/lib/api';
import type { CoEditTransport } from './provider';

/**
 * HTTP side of co-editing (#854): the typed `@lumibase/sdk` commands for
 * `/api/v1/coedit`, run on `getApiClient()` (DoD §2d: same base URL, token
 * refresh and `LumiError` with `retryAfter` as every other call).
 *
 * Commands are invoked as `command(getApiClient())`, never through
 * `getApiClient().request(...)`: Studio's client keeps the legacy
 * `request(path)` (`legacyRest`), which would take the command for a path.
 */
export { COEDIT_SESSION_HEADER } from '@lumibase/sdk';

export const coEditTransport: CoEditTransport = {
  getState: (doc, stateVector) => getCoEditState(doc, { stateVector })(getApiClient()),
  postUpdate: (body, sessionId) => postCoEditUpdate(body, { sessionId })(getApiClient()),
  checkpoint: (doc) => checkpointCoEdit(doc)(getApiClient()),
  reset: (doc) => resetCoEdit(doc)(getApiClient()),
};
