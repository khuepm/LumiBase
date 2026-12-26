/**
 * Limits of the read replica connection (#872), shared by every place that
 * opens one. Worker-safe: constants only.
 */

/**
 * `query_timeout` of the replica client, in seconds. postgres.js cancels a
 * statement that runs longer ON THE SERVER and rejects it with
 * `QUERY_TIMEOUT`, so a slow read does not keep running on the replica after
 * the request gave up on it and ran again on the primary. Below the time the
 * read routing gives one replica attempt (10 s).
 */
export const READ_QUERY_TIMEOUT_S = 8;
