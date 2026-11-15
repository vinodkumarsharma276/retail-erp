/**
 * A best guess at the city in a free-text address, for pre-filling a form a
 * person then checks. Purchase sheets give a supplier's address, state and
 * PIN but no city, and an address is written any way at all:
 * "R-6/238, RAJ NAGAR, GHAZIABAD, UTTAR PRADESH, MR. BHASIN - 9650492499".
 *
 * A known city named anywhere wins (the longest, so "Greater Noida" beats
 * "Noida"). Otherwise the last part that looks like a place: not a PIN, a
 * state, a phone number, a contact person or a street/plot.
 */

const KNOWN_CITIES = [
  'Greater Noida', 'Noida', 'Ghaziabad', 'New Delhi', 'Delhi', 'Gurugram', 'Gurgaon', 'Faridabad',
  'Meerut', 'Hapur', 'Bulandshahr', 'Modinagar', 'Muradnagar', 'Loni', 'Sonipat', 'Agra', 'Aligarh',
  'Lucknow', 'Kanpur', 'Mumbai', 'Kolkata', 'Chennai', 'Bengaluru', 'Bangalore', 'Hyderabad', 'Pune',
  'Ahmedabad', 'Jaipur', 'Chandigarh', 'Dehradun', 'Ludhiana',
];

const STATES = [
  'andhra pradesh', 'arunachal pradesh', 'assam', 'bihar', 'chhattisgarh', 'delhi', 'goa', 'gujarat',
  'haryana', 'himachal pradesh', 'jharkhand', 'karnataka', 'kerala', 'madhya pradesh', 'maharashtra',
  'manipur', 'meghalaya', 'mizoram', 'nagaland', 'odisha', 'punjab', 'rajasthan', 'sikkim', 'tamil nadu',
  'telangana', 'tripura', 'uttar pradesh', 'uttarakhand', 'west bengal', 'up', 'u p', 'india',
];

/** Words that mark a street, plot or locality rather than a city. */
const NOT_A_CITY = /\b(nagar|vihar|colony|road|marg|enclave|market|area|block|sector|sec|phase|extn|extension|near|opp|floor|plot|shop|gali|chowk|apartments?|appartments?|complex|tower|industrial|basement)\b/i;

const titleCase = (s: string) => s.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase());

export function guessCityFromAddress(address: string | null | undefined): string {
  const text = String(address ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';

  const known = KNOWN_CITIES
    .filter((city) => new RegExp(`\\b${city.replace(/ /g, '\\s+')}\\b`, 'i').test(text))
    .sort((a, b) => b.length - a.length)[0];
  if (known) return known;

  const parts = text.split(/[,\n]/).map((p) => p.trim()).filter(Boolean).reverse();
  for (const raw of parts) {
    if (/^(mr|mrs|ms|m\/s)\b/i.test(raw)) continue;
    // "GHAZIABAD TEL-2740929" → "GHAZIABAD"
    const part = raw
      .split(/\b(?:tel|mob|mobile|ph|phone|contact)\b/i)[0]
      .replace(/\(.*?\)/g, '')
      .replace(/[-.\s]+$/, '')
      .trim();
    if (!part || /\d/.test(part) || NOT_A_CITY.test(part)) continue;
    if (STATES.includes(part.toLowerCase().replace(/[^a-z ]/g, '').trim())) continue;
    return titleCase(part);
  }
  return '';
}
