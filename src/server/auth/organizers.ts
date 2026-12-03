import "server-only";

import type { Identity } from "./identity";

export function isOrganizer(identity: Identity | null): boolean {
  if (!identity) return false;

  const email = identity.email.trim().toLowerCase();
  const allowlist = process.env.CTC_ORGANIZER_EMAILS;
  return Boolean(
    email &&
    allowlist?.split(",").some((entry) => entry.trim().toLowerCase() === email),
  );
}
