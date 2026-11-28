/** A host's registrable site: "www.shop.example.com" → "example.com", "example.co.uk" stays three parts. */
export function regSiteOf(host: string): string {
  const h = String(host || '').toLowerCase().replace(/^\.+|\.+$/g, '');
  const p = h.split('.').filter(Boolean);
  if (p.length < 2) return h;
  const two = p.slice(-2).join('.');
  return /^(?:co|com|org|net|ac|gov|edu)\.[a-z]{2}$/.test(two) && p.length > 2 ? p.slice(-3).join('.') : two;
}
