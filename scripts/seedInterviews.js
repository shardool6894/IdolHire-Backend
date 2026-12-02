// Usage: node scripts/seedInterviews.js
// Adds an SDE sequence with judged coding questions (sample + hidden tests, incl. a performance test) and a
// system design question. First half of the interview has the Helper off, second half on (see interviewTypes).
require("dotenv").config();
const mongoose = require("mongoose");
const QuestionSequence = require("../models/questionSequence");

const t = (input, expected, hidden = false) => ({ input, expected, hidden });
const big = Array.from({ length: 100000 }, (_, i) => i * 2 + 1);

const questions = [
  {
    kind: "code", aiAllowed: false, axis: "Problem Solving", timeLimitMs: 2000,
    prompt: "Two Sum. Input: n on the first line, n space-separated integers on the second, target on the third. Exactly one pair of different positions sums to target. Print its 0-based indices i and j (i < j) separated by a space. n can be up to 100000.",
    guidance: "Expect a hash map, O(n). O(n^2) should time out on the large hidden test.",
    testCases: [
      t("4\n2 7 11 15\n9", "0 1"), t("3\n3 2 4\n6", "1 2"),
      t("2\n3 3\n6", "0 1", true), t("5\n-1 -2 -3 -4 -5\n-8", "2 4", true),
      t(`100000\n${big.join(" ")}\n${big[99998] + big[99999]}`, "99998 99999", true),
    ],
  },
  {
    kind: "code", aiAllowed: false, axis: "Problem Solving", timeLimitMs: 2000,
    prompt: "Valid Parentheses. Input: one line containing only ()[]{}. Print true if every bracket is closed by the same type in the correct order, else false. The line can be up to 100000 characters.",
    guidance: "Expect a stack, O(n). Watch for a closing bracket first and for leftover openers.",
    testCases: [
      t("()[]{}", "true"), t("(]", "false"), t("([)]", "false", true), t("{[]}", "true", true),
      t(")", "false", true), t("(".repeat(50000) + ")".repeat(50000), "true", true), t("(".repeat(100000), "false", true),
    ],
  },
  {
    kind: "code", aiAllowed: true, axis: "Problem Solving", timeLimitMs: 2000,
    prompt: "Merge Intervals. Input: n, then n lines each 'a b' (a <= b). Merge all overlapping or touching intervals and print them sorted, one 'a b' per line.",
    guidance: "Sort by start, sweep once. Touching intervals (4 4) merge. Input is unsorted.",
    testCases: [
      t("4\n1 3\n2 6\n8 10\n15 18", "1 6\n8 10\n15 18"), t("2\n1 4\n4 5", "1 5"),
      t("1\n5 5", "5 5", true), t("3\n1 10\n2 3\n4 5", "1 10", true), t("3\n6 8\n1 3\n2 4", "1 4\n6 8", true),
    ],
  },
  {
    kind: "design", aiAllowed: true, axis: "System Design",
    prompt: "Design a URL shortener used by 100M users (about 100M new links and 10B redirects per month). Cover: requirements and assumptions, API, data model, how short codes are generated, read path and caching, scaling and failure handling, and the trade-offs you chose.",
    guidance: "Strong: clarifies read-heavy ratio (~100:1) and does back-of-envelope QPS and storage; REST API with create and redirect (301 vs 302 trade-off); key-value store; code generation by counter/base62 or hash with collision handling; cache and CDN; sharding; replication; rate limiting; analytics decoupled; expiry. Penalise ignoring scale, no trade-offs, or buzzwords without reasons.",
  },
];

(async () => {
  await mongoose.connect(process.env.MONGODB_URI);
  await QuestionSequence.findOneAndUpdate(
    { name: "SDE: Coding + System Design" },
    { name: "SDE: Coding + System Design", domain: "SDE", sourceMaterial: "Hash maps give O(1) average lookup. A stack is last in, first out. Sorting is O(n log n). Back-of-envelope estimates: seconds per day ~ 86400, a month ~ 2.5M seconds.", questions },
    { upsert: true, new: true, runValidators: true }
  );
  console.log("Seeded SDE: Coding + System Design");
  await mongoose.disconnect();
})();
