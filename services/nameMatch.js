// Typo-tolerant name matching for the recruiter's candidate search. Pure (no database).
//
// Every word the recruiter typed has to match a different word of the candidate's name, either as a
// prefix ("jo" -> "John") or within a small number of typos ("jon" -> "John", "smtih" -> "Smith").
// Short words get no typo allowance, otherwise two-letter queries would match half the table.

const MAX_QUERY_WORDS = 5;

// Lower-case, drop Latin accents ("José" -> "jose"). Only U+0300-U+036F is stripped, so combining
// marks in other scripts (Devanagari vowel signs, etc.) are left alone and names stay searchable.
const fold = (s) =>
  String(s ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

const words = (s) => fold(s).split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);

// Optimal string alignment distance: insert, delete, substitute, or swap two neighbours = 1 edit.
function distance(a, b) {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev2 = null;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        v = Math.min(v, prev2[j - 2] + 1);
      }
      cur[j] = v;
    }
    prev2 = prev;
    prev = cur;
  }
  return prev[n];
}

const allowedTypos = (len) => (len < 3 ? 0 : len < 6 ? 1 : 2);

// Cost of matching one typed word against one word of a name, or Infinity if it doesn't match.
function wordCost(q, t) {
  if (t.startsWith(q)) return 0;
  const max = allowedTypos(q.length);
  if (!max) return Infinity;
  // Compare against the start of the name word (the user may still be typing) and the whole word.
  let best = distance(q, t);
  for (let len = q.length - 1; len <= q.length + 1; len++) {
    if (len > 0 && len < t.length) best = Math.min(best, distance(q, t.slice(0, len)));
  }
  return best <= max ? best : Infinity;
}

// Total cost of matching every query word to a distinct name word, or Infinity.
function nameCost(queryWords, nameWords) {
  const free = [...nameWords];
  let total = 0;
  // Longest words first: they are the most specific, so they get first pick.
  for (const q of [...queryWords].sort((a, b) => b.length - a.length)) {
    let bestIdx = -1;
    let bestCost = Infinity;
    free.forEach((t, i) => {
      const c = wordCost(q, t);
      if (c < bestCost) {
        bestCost = c;
        bestIdx = i;
      }
    });
    if (bestIdx === -1) return Infinity;
    free.splice(bestIdx, 1);
    total += bestCost;
  }
  return total;
}

// items: anything with a `name`. Returns the matching ones, best first, at most `limit`.
function rankByName(query, items, limit = 10) {
  const queryWords = words(query).slice(0, MAX_QUERY_WORDS);
  if (!queryWords.length) return [];

  const scored = [];
  for (const item of items) {
    const nameWords = words(item.name);
    if (!nameWords.length) continue;
    const cost = nameCost(queryWords, nameWords);
    if (cost !== Infinity) scored.push({ item, cost, len: nameWords.join(" ").length });
  }

  scored.sort(
    (a, b) =>
      a.cost - b.cost || // fewer typos first
      a.len - b.len || // then the tighter match ("Ann Lee" before "Ann Marie Lee-Jones")
      String(a.item.name).localeCompare(String(b.item.name))
  );
  return scored.slice(0, limit).map((s) => s.item);
}

module.exports = { rankByName, distance, words };
