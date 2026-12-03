export const SUPPORT_EMAIL = "support@interacti.xyz";

export function supportMailto(subject?: string): string {
  const href = `mailto:${SUPPORT_EMAIL}`;
  return subject === undefined ? href : `${href}?subject=${encodeURIComponent(subject)}`;
}
