/** Errors the site doctor reports to callers, with their HTTP status. The codes are part of the API. */
export const SITE_DOCTOR_ERRORS = {
  /** The site's database cannot be read; an empty report would look like a healthy site. */
  SITE_DOCTOR_UNAVAILABLE: 503,
} as const;

export type SiteDoctorErrorCode = keyof typeof SITE_DOCTOR_ERRORS;

export class SiteDoctorError extends Error {
  readonly status: (typeof SITE_DOCTOR_ERRORS)[SiteDoctorErrorCode];

  constructor(readonly code: SiteDoctorErrorCode, message: string) {
    super(message);
    this.name = 'SiteDoctorError';
    this.status = SITE_DOCTOR_ERRORS[code];
  }
}
