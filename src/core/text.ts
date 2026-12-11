/**
 * Name normalisation and fuzzy matching for station names.
 *
 * "Köln Hbf", "koeln hauptbahnhof" and "Koln Hbf" all normalise to the tokens
 * ["koeln", "hbf"] (umlauts are expanded, accents removed, punctuation split).
 */

const SYNONYMS: Record<string, string> = {
  hauptbahnhof: "hbf",
  hbhf: "hbf",
  hb: "hbf",
  flughafen: "flughafen",
  airport: "flughafen",
};

/** Words that carry no information for matching station names. */
const STOPWORDS = new Set([
  "am",
  "an",
  "der",
  "die",
  "das",
  "im",
  "in",
  "bei",
  "a",
  "i",
  "station",
  "bahnhof",
  "bhf",
  "bf",
]);

/** Words that are too generic to be used as the primary search term. */
const GENERIC = new Set([...STOPWORDS, "hbf", "hauptbahnhof", "süd", "nord", "ost", "west", "flughafen"]);

export function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/ä/g, "ae")
    .replace(/ö/g, "oe")
    .replace(/ü/g, "ue")
    .replace(/ß/g, "ss")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function tokenize(text: string): string[] {
  return normalize(text)
    .split(" ")
    .filter(Boolean)
    .map((t) => SYNONYMS[t] ?? t);
}

/** Tokens of a user query, without stopwords (unless nothing else is left). */
export function queryTokens(query: string): string[] {
  const tokens = tokenize(query);
  const significant = tokens.filter((t) => !STOPWORDS.has(t));
  return significant.length > 0 ? significant : tokens;
}

/**
 * The most specific word of a query in its original spelling (umlauts kept),
 * suitable for an upstream wildcard search, e.g. "Köln Hbf" -> "köln".
 */
export function primarySearchTerm(query: string): string | undefined {
  const words = query
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 0);
  const specific = words.filter((w) => !GENERIC.has(w));
  const candidates = specific.length > 0 ? specific : words;
  return [...candidates].sort((a, b) => b.length - a.length)[0];
}

/**
 * True if a station name matches query tokens: the first query token must be a
 * prefix of the first name token (usually the city), all other query tokens
 * must be prefixes of some other name token.
 *
 *   ["koeln"]            matches "Köln Hbf", "Köln Messe/Deutz", "Köln/Bonn Flughafen"
 *   ["frankfurt", "hbf"] matches "Frankfurt (Main) Hbf"
 *   ["bonn"]             does not match "Köln/Bonn Flughafen"
 */
export function nameMatchesTokens(name: string, tokens: string[]): boolean {
  const first = tokens[0];
  if (!first) return false;
  const nameTokens = tokenize(name);
  const head = nameTokens[0];
  if (!head?.startsWith(first)) return false;
  const rest = nameTokens.slice(1);
  return tokens.slice(1).every((q) => rest.some((t) => t.startsWith(q)));
}

/** Relevance score of a station name for a query (higher is better). */
export function scoreStationName(name: string, query: string, category?: number): number {
  const q = queryTokens(query);
  const n = tokenize(name);
  if (q.length === 0 || n.length === 0) return 0;
  const qn = q.join(" ");
  const nn = n.join(" ");

  let score = 0;
  if (nn === qn) score += 100;
  else if (nn.startsWith(qn)) score += 60;

  let matched = 0;
  for (const token of q) {
    if (n.some((t) => t.startsWith(token))) matched += 1;
    else if (n.some((t) => t.includes(token))) matched += 0.5;
  }
  score += (40 * matched) / q.length;
  if (n[0]?.startsWith(q[0] ?? "")) score += 20;
  // When only a city is given, prefer its main station.
  if (n.includes("hbf") && !q.includes("hbf")) score += 8;
  if (category !== undefined && category >= 1 && category <= 7) score += (8 - category) * 3;
  score -= Math.max(0, n.length - q.length) * 1.5;
  return score;
}

/** Parses a train designation like "ICE 945", "RE1", "S 6" into a comparable key. */
export function trainKey(text: string): string {
  return text.toUpperCase().replace(/[^A-Z0-9]/g, "");
}
