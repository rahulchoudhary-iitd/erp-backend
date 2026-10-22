/**
 * The logo is stored as the file's key (or a plain external https / data URL). Earlier versions of the settings page
 * saved a download link that also carried the uploader's short-lived access token; turn those back into the bare key
 * so no token is stored or served, and the logo keeps working after the token expires.
 */
export function cleanLogoUrl<T extends string | null | undefined>(v: T): T {
  if (!v) return v;
  if (/\/files\?/.test(v)) {
    const key = /[?&]key=([^&]+)/.exec(v)?.[1];
    if (key) return decodeURIComponent(key) as T;
  }
  return v.replace(/([?&])access_token=[^&]*&?/, '$1').replace(/[?&]$/, '') as T;
}

export function cleanBranding<T extends { logoUrl?: string | null } | undefined | null>(b: T): T {
  if (!b) return b;
  const o: any = (b as any).toObject?.() ?? b;
  return { ...o, ...(o.logoUrl ? { logoUrl: cleanLogoUrl(o.logoUrl) } : {}) };
}
