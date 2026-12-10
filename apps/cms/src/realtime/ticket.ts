/**
 * Realtime ticket type (`typ` claim). Tickets, doc grants (`typ: 'coedit'`),
 * access tokens and single-purpose tokens are all HS256 JWTs signed with
 * `JWT_SECRET`, so the socket upgrade (Cloudflare route and Node hub) accepts
 * only a JWT that says it is a realtime ticket.
 */
export const REALTIME_TICKET_TYPE = 'realtime';

export function isRealtimeTicket(payload: Record<string, unknown>): boolean {
  return payload.typ === REALTIME_TICKET_TYPE;
}
