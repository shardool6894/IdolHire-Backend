// Coding problems judged by test cases (HackerRank / LeetCode style), used by `npm run seed`.
//
// Each problem has a reference solution (`solve`: input text -> expected output text). The seed script runs it
// to produce every expected output, so the answers are computed rather than typed by hand. Test inputs are
// either written out or built by seeded generators, so re-seeding always produces the same cases.
//
// All inputs are whitespace-separated tokens. The starter code per language already parses them, so the
// candidate only writes the function (or class) marked in it.

// ---------- deterministic randomness ----------
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const ri = (r, lo, hi) => lo + Math.floor(r() * (hi - lo + 1));

// ---------- Two Sum ----------
const twoSum = {
  axis: "Arrays & Hashing",
  prompt: [
    "Two Sum",
    "",
    "Given an array of integers and a target, find the two different positions i < j whose values add up to the target. Exactly one such pair exists.",
    "",
    "Input: n on the first line, the n integers on the second line, the target on the third line.",
    "Output: i and j (0-based, i < j) separated by a space.",
    "",
    "Constraints: 2 <= n <= 100000, values and target fit in a 32-bit signed integer. Aim for better than O(n^2).",
  ].join("\n"),
  guidance:
    "Strong: one pass with a hash map from value to index (O(n) time, O(n) space). Brute force is O(n^2) and fails the largest hidden case. Cases cover duplicates (3 + 3), negatives, the pair at the very end and n = 100000.",
  solve(input) {
    const t = input.split(/\s+/).filter(Boolean).map(Number);
    const n = t[0];
    const nums = t.slice(1, 1 + n);
    const target = t[1 + n];
    const seen = new Map();
    for (let j = 0; j < n; j++) {
      if (seen.has(target - nums[j])) return `${seen.get(target - nums[j])} ${j}`;
      seen.set(nums[j], j);
    }
    throw new Error("no pair");
  },
  tests() {
    const mk = (nums, target) => `${nums.length}\n${nums.join(" ")}\n${target}\n`;
    const r = rng(11);
    // Random distinct values with exactly one pair that sums to the target.
    const unique = (n, lo, hi) => {
      for (;;) {
        const set = new Set();
        while (set.size < n) set.add(ri(r, lo, hi));
        const nums = [...set];
        const i = ri(r, 0, n - 2);
        const j = ri(r, i + 1, n - 1);
        const target = nums[i] + nums[j];
        const count = new Map(nums.map((v) => [v, 1]));
        let pairs = 0;
        for (const v of nums) if (v < target - v && count.has(target - v)) pairs++;
        if (pairs === 1) return mk(nums, target);
      }
    };
    const big = [];
    for (let k = 0; k < 99998; k++) big.push(k + 1);
    big.push(1_000_001, 1_000_002);
    return [
      { sample: true, input: mk([2, 7, 11, 15], 9) },
      { sample: true, input: mk([3, 2, 4], 6) },
      { input: mk([3, 3], 6) },
      { input: mk([-1, -2, -3, -4, -5], -8) },
      { input: mk([0, 4, 3, 0], 0) },
      { input: mk([1000000000, 5, -1000000000, 7], 12) },
      { input: unique(50, -1000, 1000) },
      { input: unique(2000, -1_000_000, 1_000_000) },
      { input: mk(big, 2_000_003) }, // pair at the very end, n = 100000: O(n^2) will not finish
    ];
  },
  starter: {
    python: String.raw`import sys

def solve(nums, target):
    # Return the two indices [i, j] with i < j whose values add up to target.
    return [0, 1]

def main():
    data = sys.stdin.read().split()
    n = int(data[0])
    nums = [int(x) for x in data[1:1 + n]]
    target = int(data[1 + n])
    i, j = solve(nums, target)
    print(i, j)

main()
`,
    javascript: String.raw`const data = require("fs").readFileSync(0, "utf8").split(/\s+/).filter(Boolean);

function solve(nums, target) {
  // Return the two indices [i, j] with i < j whose values add up to target.
  return [0, 1];
}

const n = Number(data[0]);
const nums = data.slice(1, 1 + n).map(Number);
const target = Number(data[1 + n]);
const [i, j] = solve(nums, target);
console.log(i + " " + j);
`,
    java: String.raw`import java.util.*;

public class Main {
    static int[] solve(int[] nums, int target) {
        // Return the two indices {i, j} with i < j whose values add up to target.
        return new int[]{0, 1};
    }

    public static void main(String[] args) {
        Scanner in = new Scanner(System.in);
        int n = in.nextInt();
        int[] nums = new int[n];
        for (int k = 0; k < n; k++) nums[k] = in.nextInt();
        int target = in.nextInt();
        int[] r = solve(nums, target);
        System.out.println(r[0] + " " + r[1]);
    }
}
`,
    cpp: String.raw`#include <bits/stdc++.h>
using namespace std;

vector<int> solve(const vector<int>& nums, int target) {
    // Return the two indices {i, j} with i < j whose values add up to target.
    return {0, 1};
}

int main() {
    ios::sync_with_stdio(false);
    cin.tie(nullptr);
    int n;
    cin >> n;
    vector<int> nums(n);
    for (auto& x : nums) cin >> x;
    int target;
    cin >> target;
    vector<int> r = solve(nums, target);
    cout << r[0] << " " << r[1] << "\n";
}
`,
  },
};

// ---------- Valid Parentheses ----------
const validParens = {
  axis: "Stacks",
  prompt: [
    "Valid Brackets",
    "",
    "A string contains only the characters ( ) [ ] { }. It is valid when every opening bracket is closed by the same type of bracket, in the correct order.",
    "",
    "Input: one line with the string.",
    "Output: true if it is valid, otherwise false.",
    "",
    "Constraints: 1 <= length <= 200000.",
  ].join("\n"),
  guidance:
    "Strong: a stack. Push openers; on a closer the stack must be non-empty and its top must match; at the end it must be empty. O(n) time and space. A counter per bracket type is wrong ('([)]'). Hidden cases include a lone closer, odd length, and 100000 nested brackets (deep recursion or O(n^2) string replacement fails).",
  solve(input) {
    const s = input.trim();
    const pair = { ")": "(", "]": "[", "}": "{" };
    const st = [];
    for (const c of s) {
      if (pair[c]) {
        if (st.pop() !== pair[c]) return "false";
      } else st.push(c);
    }
    return st.length === 0 ? "true" : "false";
  },
  tests() {
    const r = rng(23);
    const open = "([{";
    const close = ")]}";
    const balanced = (pairs) => {
      const out = [];
      const st = [];
      let opened = 0;
      while (out.length < pairs * 2) {
        if (opened < pairs && (st.length === 0 || r() < 0.55)) {
          const k = ri(r, 0, 2);
          out.push(open[k]);
          st.push(close[k]);
          opened++;
        } else out.push(st.pop());
      }
      return out.join("");
    };
    const nested = "(".repeat(100000) + ")".repeat(100000);
    return [
      { sample: true, input: "()[]{}\n" },
      { sample: true, input: "([)]\n" },
      { input: "{[]}\n" },
      { input: "(\n" },
      { input: ")(\n" },
      { input: "((()\n" },
      { input: "]\n" },
      { input: balanced(40) + "\n" },
      { input: balanced(5000) + "\n" },
      { input: balanced(5000).slice(0, -1) + "}\n" },
      { input: nested + "\n" },
    ];
  },
  starter: {
    python: String.raw`import sys

def solve(s):
    # Return True if every bracket in s is closed correctly.
    return False

def main():
    s = sys.stdin.read().strip()
    print("true" if solve(s) else "false")

main()
`,
    javascript: String.raw`const s = require("fs").readFileSync(0, "utf8").trim();

function solve(s) {
  // Return true if every bracket in s is closed correctly.
  return false;
}

console.log(solve(s) ? "true" : "false");
`,
    java: String.raw`import java.util.*;

public class Main {
    static boolean solve(String s) {
        // Return true if every bracket in s is closed correctly.
        return false;
    }

    public static void main(String[] args) {
        Scanner in = new Scanner(System.in);
        String s = in.next();
        System.out.println(solve(s) ? "true" : "false");
    }
}
`,
    cpp: String.raw`#include <bits/stdc++.h>
using namespace std;

bool solve(const string& s) {
    // Return true if every bracket in s is closed correctly.
    return false;
}

int main() {
    string s;
    cin >> s;
    cout << (solve(s) ? "true" : "false") << "\n";
}
`,
  },
};

// ---------- Merge Intervals ----------
const mergeIntervals = {
  axis: "Sorting & Intervals",
  prompt: [
    "Merge Intervals",
    "",
    "Given a list of closed intervals [start, end], merge every group of overlapping intervals. Intervals that touch (one ends where the next starts) also merge.",
    "",
    "Input: n on the first line, then n lines each with start and end.",
    "Output: the merged intervals sorted by start, one per line as 'start end'.",
    "",
    "Constraints: 1 <= n <= 20000, start <= end, values fit in a 32-bit signed integer. The input is not sorted.",
  ].join("\n"),
  guidance:
    "Strong: sort by start, then sweep, extending the current interval while next.start <= current.end. O(n log n). Credit handling of touching intervals, nested intervals, and negative values. Not sorting first is the usual failure.",
  solve(input) {
    const t = input.split(/\s+/).filter(Boolean).map(Number);
    const n = t[0];
    const iv = [];
    for (let i = 0; i < n; i++) iv.push([t[1 + 2 * i], t[2 + 2 * i]]);
    iv.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const out = [];
    for (const [s, e] of iv) {
      if (out.length && s <= out[out.length - 1][1]) out[out.length - 1][1] = Math.max(out[out.length - 1][1], e);
      else out.push([s, e]);
    }
    return out.map((x) => x.join(" ")).join("\n");
  },
  tests() {
    const mk = (iv) => `${iv.length}\n${iv.map((x) => x.join(" ")).join("\n")}\n`;
    const r = rng(37);
    const random = (n, span, maxLen) => {
      const iv = [];
      for (let i = 0; i < n; i++) {
        const s = ri(r, -span, span);
        iv.push([s, s + ri(r, 0, maxLen)]);
      }
      return iv;
    };
    return [
      { sample: true, input: mk([[1, 3], [2, 6], [8, 10], [15, 18]]) },
      { sample: true, input: mk([[1, 4], [4, 5]]) },
      { input: mk([[5, 5]]) },
      { input: mk([[8, 10], [1, 3], [2, 6], [15, 18]]) }, // unsorted
      { input: mk([[1, 10], [2, 3], [4, 5]]) }, // nested
      { input: mk([[-10, -5], [-7, -1], [0, 0], [0, 2]]) },
      { input: mk([[1, 2], [3, 4], [5, 6]]) }, // nothing merges
      { input: mk(random(200, 500, 20)) },
      { input: mk(random(20000, 1_000_000, 5_000)) },
    ];
  },
  starter: {
    python: String.raw`import sys

def solve(intervals):
    # intervals is a list of [start, end]. Return the merged intervals, sorted by start.
    return intervals

def main():
    data = sys.stdin.read().split()
    n = int(data[0])
    intervals = [[int(data[1 + 2 * i]), int(data[2 + 2 * i])] for i in range(n)]
    print("\n".join(str(a) + " " + str(b) for a, b in solve(intervals)))

main()
`,
    javascript: String.raw`const data = require("fs").readFileSync(0, "utf8").split(/\s+/).filter(Boolean).map(Number);

function solve(intervals) {
  // intervals is an array of [start, end]. Return the merged intervals, sorted by start.
  return intervals;
}

const n = data[0];
const intervals = [];
for (let i = 0; i < n; i++) intervals.push([data[1 + 2 * i], data[2 + 2 * i]]);
console.log(solve(intervals).map((x) => x[0] + " " + x[1]).join("\n"));
`,
    java: String.raw`import java.util.*;

public class Main {
    static List<int[]> solve(int[][] intervals) {
        // Return the merged intervals, sorted by start.
        return Arrays.asList(intervals);
    }

    public static void main(String[] args) {
        Scanner in = new Scanner(System.in);
        int n = in.nextInt();
        int[][] intervals = new int[n][2];
        for (int i = 0; i < n; i++) {
            intervals[i][0] = in.nextInt();
            intervals[i][1] = in.nextInt();
        }
        StringBuilder sb = new StringBuilder();
        for (int[] x : solve(intervals)) sb.append(x[0]).append(' ').append(x[1]).append('\n');
        System.out.print(sb);
    }
}
`,
    cpp: String.raw`#include <bits/stdc++.h>
using namespace std;

vector<pair<int, int>> solve(vector<pair<int, int>> intervals) {
    // Return the merged intervals, sorted by start.
    return intervals;
}

int main() {
    ios::sync_with_stdio(false);
    cin.tie(nullptr);
    int n;
    cin >> n;
    vector<pair<int, int>> intervals(n);
    for (auto& p : intervals) cin >> p.first >> p.second;
    for (auto& p : solve(intervals)) cout << p.first << " " << p.second << "\n";
}
`,
  },
};

// ---------- Number of Islands ----------
const islands = {
  axis: "Graph Traversal",
  prompt: [
    "Count the Islands",
    "",
    "A grid is made of '1' (land) and '0' (water). An island is a group of land cells connected horizontally or vertically (not diagonally). Count the islands.",
    "",
    "Input: R and C on the first line, then R lines each with C characters.",
    "Output: the number of islands.",
    "",
    "Constraints: 1 <= R, C <= 200.",
  ].join("\n"),
  guidance:
    "Strong: scan every cell; on unvisited land count one island and flood fill with DFS or BFS (or union-find). O(R*C). Credit bounds checks, not treating diagonals as connected, and avoiding stack overflow: the all-land 200x200 case needs 40000 levels of recursion, so recursive DFS must raise the recursion limit or go iterative.",
  solve(input) {
    const [rc, ...rows] = input.trim().split(/\s+/);
    const R = Number(rc);
    const C = Number(rows.shift());
    const g = rows.slice(0, R).map((x) => x.split(""));
    let count = 0;
    for (let i = 0; i < R; i++)
      for (let j = 0; j < C; j++) {
        if (g[i][j] !== "1") continue;
        count++;
        const st = [[i, j]];
        g[i][j] = "0";
        while (st.length) {
          const [a, b] = st.pop();
          for (const [da, db] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
            const x = a + da;
            const y = b + db;
            if (x >= 0 && y >= 0 && x < R && y < C && g[x][y] === "1") {
              g[x][y] = "0";
              st.push([x, y]);
            }
          }
        }
      }
    return String(count);
  },
  tests() {
    const mk = (rows) => `${rows.length} ${rows[0].length}\n${rows.join("\n")}\n`;
    const r = rng(53);
    const random = (R, C, p) => Array.from({ length: R }, () => Array.from({ length: C }, () => (r() < p ? "1" : "0")).join(""));
    const fill = (R, C, ch) => Array.from({ length: R }, () => ch.repeat(C));
    return [
      { sample: true, input: mk(["11000", "11000", "00100", "00011"]) },
      { sample: true, input: mk(["111", "010", "111"]) },
      { input: mk(["1"]) },
      { input: mk(["0"]) },
      { input: mk(["101010101"]) },
      { input: mk(["10", "01"]) }, // diagonals do not connect
      { input: mk(fill(50, 50, "0")) },
      { input: mk(random(30, 40, 0.45)) },
      { input: mk(random(200, 200, 0.4)) },
      { input: mk(fill(200, 200, "1")) },
    ];
  },
  starter: {
    python: String.raw`import sys

def solve(grid):
    # grid is a list of strings made of '0' and '1'. Return the number of islands.
    return 0

def main():
    data = sys.stdin.read().split()
    rows = int(data[0])
    grid = data[2:2 + rows]
    print(solve(grid))

main()
`,
    javascript: String.raw`const data = require("fs").readFileSync(0, "utf8").split(/\s+/).filter(Boolean);

function solve(grid) {
  // grid is an array of strings made of '0' and '1'. Return the number of islands.
  return 0;
}

const rows = Number(data[0]);
console.log(solve(data.slice(2, 2 + rows)));
`,
    java: String.raw`import java.util.*;

public class Main {
    static int solve(String[] grid) {
        // grid rows are strings made of '0' and '1'. Return the number of islands.
        return 0;
    }

    public static void main(String[] args) {
        Scanner in = new Scanner(System.in);
        int rows = in.nextInt();
        in.nextInt();
        String[] grid = new String[rows];
        for (int i = 0; i < rows; i++) grid[i] = in.next();
        System.out.println(solve(grid));
    }
}
`,
    cpp: String.raw`#include <bits/stdc++.h>
using namespace std;

int solve(const vector<string>& grid) {
    // grid rows are strings made of '0' and '1'. Return the number of islands.
    return 0;
}

int main() {
    int rows, cols;
    cin >> rows >> cols;
    vector<string> grid(rows);
    for (auto& row : grid) cin >> row;
    cout << solve(grid) << "\n";
}
`,
  },
};

// ---------- Top K Frequent ----------
const topK = {
  axis: "Heaps & Frequency",
  prompt: [
    "Top K Frequent Elements",
    "",
    "Given an array of integers and k, print the k values that occur most often. Order them by frequency, highest first; values with the same frequency are ordered by value, smallest first.",
    "",
    "Input: n and k on the first line, the n integers on the second line.",
    "Output: the k values separated by spaces.",
    "",
    "Constraints: 1 <= k <= number of distinct values <= n <= 100000.",
  ].join("\n"),
  guidance:
    "Strong: count with a hash map, then a size-k heap (O(n log k)) or bucket by frequency (O(n)). Sorting all (value, count) pairs is O(n log n) and acceptable. Credit the explicit tie-break (equal counts ordered by smaller value), negatives, and k equal to the number of distinct values.",
  solve(input) {
    const t = input.split(/\s+/).filter(Boolean).map(Number);
    const [n, k] = t;
    const cnt = new Map();
    for (const v of t.slice(2, 2 + n)) cnt.set(v, (cnt.get(v) ?? 0) + 1);
    return [...cnt.entries()]
      .sort((a, b) => b[1] - a[1] || a[0] - b[0])
      .slice(0, k)
      .map((x) => x[0])
      .join(" ");
  },
  tests() {
    const mk = (k, nums) => `${nums.length} ${k}\n${nums.join(" ")}\n`;
    const r = rng(71);
    const skew = (n, distinct) => Array.from({ length: n }, () => Math.floor(distinct * r() ** 3) - 50);
    return [
      { sample: true, input: mk(2, [1, 1, 1, 2, 2, 3]) },
      { sample: true, input: mk(1, [5]) },
      { input: mk(1, [4, 4, 4, 4]) },
      { input: mk(3, [1, 2, 3]) },
      { input: mk(2, [-1, -1, 2, 2, 3]) }, // tie between -1 and 2: smaller first
      { input: mk(2, [7, 7, 8, 8, 9, 9]) },
      { input: mk(10, skew(2000, 40)) },
      { input: mk(25, skew(100000, 500)) },
      { input: mk(1000, Array.from({ length: 100000 }, (_, i) => i % 5000)) },
    ];
  },
  starter: {
    python: String.raw`import sys

def solve(nums, k):
    # Return the k most frequent values: highest frequency first, ties by smaller value first.
    return []

def main():
    data = sys.stdin.read().split()
    n, k = int(data[0]), int(data[1])
    nums = [int(x) for x in data[2:2 + n]]
    print(" ".join(str(x) for x in solve(nums, k)))

main()
`,
    javascript: String.raw`const data = require("fs").readFileSync(0, "utf8").split(/\s+/).filter(Boolean).map(Number);

function solve(nums, k) {
  // Return the k most frequent values: highest frequency first, ties by smaller value first.
  return [];
}

const [n, k] = data;
console.log(solve(data.slice(2, 2 + n), k).join(" "));
`,
    java: String.raw`import java.util.*;

public class Main {
    static List<Integer> solve(int[] nums, int k) {
        // Return the k most frequent values: highest frequency first, ties by smaller value first.
        return new ArrayList<>();
    }

    public static void main(String[] args) {
        Scanner in = new Scanner(System.in);
        int n = in.nextInt(), k = in.nextInt();
        int[] nums = new int[n];
        for (int i = 0; i < n; i++) nums[i] = in.nextInt();
        StringBuilder sb = new StringBuilder();
        for (int v : solve(nums, k)) sb.append(v).append(' ');
        System.out.println(sb.toString().trim());
    }
}
`,
    cpp: String.raw`#include <bits/stdc++.h>
using namespace std;

vector<int> solve(const vector<int>& nums, int k) {
    // Return the k most frequent values: highest frequency first, ties by smaller value first.
    return {};
}

int main() {
    ios::sync_with_stdio(false);
    cin.tie(nullptr);
    int n, k;
    cin >> n >> k;
    vector<int> nums(n);
    for (auto& x : nums) cin >> x;
    vector<int> r = solve(nums, k);
    for (size_t i = 0; i < r.size(); i++) cout << (i ? " " : "") << r[i];
    cout << "\n";
}
`,
  },
};

// ---------- Machine coding: LRU Cache ----------
const lruCache = {
  axis: "Design: LRU Cache",
  prompt: [
    "LRU Cache",
    "",
    "Implement a cache with a fixed capacity. get(key) returns the value, or -1 if the key is absent. put(key, value) inserts or updates a key. Both count as a use of that key. When a put would exceed the capacity, evict the least recently used key first.",
    "",
    "Both operations must run in O(1) average time.",
    "",
    "Input: the capacity, then the number of operations q, then q lines, each 'get key' or 'put key value'.",
    "Output: the result of every get, one per line, in order.",
    "",
    "Constraints: 1 <= capacity <= 100000, 1 <= q <= 60000.",
  ].join("\n"),
  guidance:
    "Strong: a hash map plus a doubly linked list (or a language's ordered map) so lookups and recency updates are O(1). Credit refreshing recency on get AND on a put of an existing key, evicting only when a NEW key overflows, and clean separation of the list and map logic. A plain list or array makes each operation O(n) and fails the large cases.",
  solve(input) {
    const t = input.split(/\s+/).filter(Boolean);
    const cap = Number(t[0]);
    const q = Number(t[1]);
    const m = new Map();
    const out = [];
    let p = 2;
    for (let i = 0; i < q; i++) {
      if (t[p] === "get") {
        const k = Number(t[p + 1]);
        p += 2;
        if (m.has(k)) {
          const v = m.get(k);
          m.delete(k);
          m.set(k, v);
          out.push(v);
        } else out.push(-1);
      } else {
        const k = Number(t[p + 1]);
        const v = Number(t[p + 2]);
        p += 3;
        if (m.has(k)) m.delete(k);
        else if (m.size === cap) m.delete(m.keys().next().value);
        m.set(k, v);
      }
    }
    return out.join("\n");
  },
  tests() {
    const mk = (cap, ops) => `${cap}\n${ops.length}\n${ops.join("\n")}\n`;
    const r = rng(89);
    const random = (cap, q, keys) =>
      mk(cap, Array.from({ length: q }, () => (r() < 0.5 ? `get ${ri(r, 1, keys)}` : `put ${ri(r, 1, keys)} ${ri(r, 1, 1000000)}`)));
    return [
      { sample: true, input: mk(2, ["put 1 1", "put 2 2", "get 1", "put 3 3", "get 2", "get 3"]) },
      { sample: true, input: mk(1, ["put 1 10", "put 2 20", "get 1", "get 2"]) },
      { input: mk(2, ["put 1 1", "put 2 2", "put 1 100", "put 3 3", "get 1", "get 2"]) }, // updating refreshes recency
      { input: mk(2, ["put 1 1", "put 2 2", "get 1", "get 1", "put 3 3", "get 2", "get 1", "get 3"]) },
      { input: mk(3, ["get 5", "put 5 5", "get 5"]) },
      { input: mk(1, ["put 1 1", "put 1 2", "get 1"]) }, // same key is not an eviction
      { input: random(5, 500, 12) },
      { input: random(1000, 30000, 3000) },
      { input: random(20000, 60000, 40000) }, // O(n) per operation will not finish
    ];
  },
  starter: {
    python: String.raw`import sys

class LRUCache:
    def __init__(self, capacity):
        pass

    def get(self, key):
        # Return the value, or -1 if the key is absent.
        return -1

    def put(self, key, value):
        pass

def main():
    data = sys.stdin.read().split()
    cache = LRUCache(int(data[0]))
    q = int(data[1])
    pos = 2
    out = []
    for _ in range(q):
        if data[pos] == "get":
            out.append(str(cache.get(int(data[pos + 1]))))
            pos += 2
        else:
            cache.put(int(data[pos + 1]), int(data[pos + 2]))
            pos += 3
    print("\n".join(out))

main()
`,
    javascript: String.raw`const data = require("fs").readFileSync(0, "utf8").split(/\s+/).filter(Boolean);

class LRUCache {
  constructor(capacity) {}

  get(key) {
    // Return the value, or -1 if the key is absent.
    return -1;
  }

  put(key, value) {}
}

const cache = new LRUCache(Number(data[0]));
const q = Number(data[1]);
let pos = 2;
const out = [];
for (let i = 0; i < q; i++) {
  if (data[pos] === "get") {
    out.push(cache.get(Number(data[pos + 1])));
    pos += 2;
  } else {
    cache.put(Number(data[pos + 1]), Number(data[pos + 2]));
    pos += 3;
  }
}
console.log(out.join("\n"));
`,
    java: String.raw`import java.util.*;

public class Main {
    static class LRUCache {
        LRUCache(int capacity) {}

        int get(int key) {
            // Return the value, or -1 if the key is absent.
            return -1;
        }

        void put(int key, int value) {}
    }

    public static void main(String[] args) {
        Scanner in = new Scanner(System.in);
        LRUCache cache = new LRUCache(in.nextInt());
        int q = in.nextInt();
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < q; i++) {
            String op = in.next();
            if (op.equals("get")) sb.append(cache.get(in.nextInt())).append('\n');
            else cache.put(in.nextInt(), in.nextInt());
        }
        System.out.print(sb);
    }
}
`,
    cpp: String.raw`#include <bits/stdc++.h>
using namespace std;

class LRUCache {
public:
    LRUCache(int capacity) {}

    int get(int key) {
        // Return the value, or -1 if the key is absent.
        return -1;
    }

    void put(int key, int value) {}
};

int main() {
    ios::sync_with_stdio(false);
    cin.tie(nullptr);
    int capacity, q;
    cin >> capacity >> q;
    LRUCache cache(capacity);
    while (q--) {
        string op;
        cin >> op;
        if (op == "get") {
            int key;
            cin >> key;
            cout << cache.get(key) << "\n";
        } else {
            int key, value;
            cin >> key >> value;
            cache.put(key, value);
        }
    }
}
`,
  },
};

// ---------- Machine coding: Rate limiter ----------
const rateLimiter = {
  axis: "Design: Rate Limiter",
  prompt: [
    "Sliding Window Rate Limiter",
    "",
    "Build a rate limiter that allows at most `limit` requests per key within any window of `window` seconds. A request at time t is allowed if fewer than `limit` ALLOWED requests for the same key happened in the time range (t - window, t]. Rejected requests do not count toward the limit.",
    "",
    "Input: limit, window and q on the first line, then q lines 'key t'. Times never decrease.",
    "Output: 'true' if the request is allowed, otherwise 'false', one per line.",
    "",
    "Constraints: 1 <= limit <= 1000, 1 <= window <= 10^9, 1 <= q <= 60000. Keys are strings without spaces.",
  ].join("\n"),
  guidance:
    "Strong: per key, a queue (deque) of allowed timestamps; drop those <= t - window, then allow if the size is below the limit. Amortised O(1) per request. Credit the exclusive left edge of the window (t - window itself has expired), counting only allowed requests, independent state per key, and discussing the memory trade-off versus a fixed window or token bucket. Resetting a counter every `window` seconds (fixed window) is wrong at the boundary.",
  solve(input) {
    const t = input.split(/\s+/).filter(Boolean);
    const limit = Number(t[0]);
    const window = Number(t[1]);
    const q = Number(t[2]);
    const per = new Map();
    const out = [];
    for (let i = 0; i < q; i++) {
      const key = t[3 + 2 * i];
      const time = Number(t[4 + 2 * i]);
      if (!per.has(key)) per.set(key, { q: [], head: 0 });
      const s = per.get(key);
      while (s.head < s.q.length && s.q[s.head] <= time - window) s.head++;
      if (s.q.length - s.head < limit) {
        s.q.push(time);
        out.push("true");
      } else out.push("false");
    }
    return out.join("\n");
  },
  tests() {
    const mk = (limit, window, reqs) => `${limit} ${window} ${reqs.length}\n${reqs.map((x) => x.join(" ")).join("\n")}\n`;
    const r = rng(97);
    const random = (limit, window, q, keys, maxStep) => {
      let time = 0;
      return mk(limit, window, Array.from({ length: q }, () => [`user${ri(r, 1, keys)}`, (time += ri(r, 0, maxStep))]));
    };
    return [
      { sample: true, input: mk(2, 10, [["a", 1], ["a", 2], ["a", 3], ["a", 11], ["a", 12]]) },
      { sample: true, input: mk(1, 5, [["a", 0], ["b", 0], ["a", 4], ["a", 5]]) },
      { input: mk(3, 1, [["a", 5], ["a", 5], ["a", 5], ["a", 5], ["a", 6]]) },
      { input: mk(2, 10, [["a", 0], ["a", 5], ["a", 9], ["a", 10], ["a", 15]]) }, // t - window is expired
      { input: mk(1, 3, [["a", 0], ["a", 1], ["a", 2], ["a", 3]]) }, // rejected requests do not count
      { input: random(5, 20, 300, 3, 4) },
      { input: random(100, 1000, 20000, 50, 3) },
      { input: random(1000, 1_000_000_000, 60000, 2, 1000) },
    ];
  },
  starter: {
    python: String.raw`import sys

class RateLimiter:
    def __init__(self, limit, window):
        pass

    def allow(self, key, t):
        # Return True if the request is allowed.
        return True

def main():
    data = sys.stdin.read().split()
    limiter = RateLimiter(int(data[0]), int(data[1]))
    q = int(data[2])
    out = []
    for i in range(q):
        out.append("true" if limiter.allow(data[3 + 2 * i], int(data[4 + 2 * i])) else "false")
    print("\n".join(out))

main()
`,
    javascript: String.raw`const data = require("fs").readFileSync(0, "utf8").split(/\s+/).filter(Boolean);

class RateLimiter {
  constructor(limit, window) {}

  allow(key, t) {
    // Return true if the request is allowed.
    return true;
  }
}

const limiter = new RateLimiter(Number(data[0]), Number(data[1]));
const q = Number(data[2]);
const out = [];
for (let i = 0; i < q; i++) out.push(limiter.allow(data[3 + 2 * i], Number(data[4 + 2 * i])) ? "true" : "false");
console.log(out.join("\n"));
`,
    java: String.raw`import java.util.*;

public class Main {
    static class RateLimiter {
        RateLimiter(int limit, long window) {}

        boolean allow(String key, long t) {
            // Return true if the request is allowed.
            return true;
        }
    }

    public static void main(String[] args) {
        Scanner in = new Scanner(System.in);
        RateLimiter limiter = new RateLimiter(in.nextInt(), in.nextLong());
        int q = in.nextInt();
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < q; i++) {
            String key = in.next();
            long t = in.nextLong();
            sb.append(limiter.allow(key, t) ? "true" : "false").append('\n');
        }
        System.out.print(sb);
    }
}
`,
    cpp: String.raw`#include <bits/stdc++.h>
using namespace std;

class RateLimiter {
public:
    RateLimiter(int limit, long long window) {}

    bool allow(const string& key, long long t) {
        // Return true if the request is allowed.
        return true;
    }
};

int main() {
    ios::sync_with_stdio(false);
    cin.tie(nullptr);
    int limit, q;
    long long window;
    cin >> limit >> window >> q;
    RateLimiter limiter(limit, window);
    while (q--) {
        string key;
        long long t;
        cin >> key >> t;
        cout << (limiter.allow(key, t) ? "true" : "false") << "\n";
    }
}
`,
  },
};

// ---------- turn a problem into a question document ----------
function toQuestion(problem, { aiAllowed, timeLimitMs = 2000, memoryLimitMb = 256, trapClaim }) {
  const testCases = problem.tests().map((t) => ({
    input: t.input,
    expected: problem.solve(t.input),
    sample: Boolean(t.sample),
    weight: 1,
  }));
  return {
    axis: problem.axis,
    prompt: problem.prompt,
    guidance: problem.guidance,
    ...(trapClaim ? { trapClaim } : {}),
    aiAllowed,
    coding: {
      languages: ["python", "javascript", "java", "cpp"],
      timeLimitMs,
      memoryLimitMb,
      compare: "lines",
      starterCode: problem.starter,
      testCases,
    },
  };
}

const codingSequences = (dsaSourceMaterial) => [
  {
    name: "SDE: DSA Coding Challenges (Test Cases)",
    domain: "SDE",
    track: "dsa",
    sourceMaterial: dsaSourceMaterial,
    // Same 5-then-5 style split as every SDE interview: the first half has the Helper locked.
    questions: [
      toQuestion(twoSum, { aiAllowed: false }),
      toQuestion(validParens, { aiAllowed: false }),
      toQuestion(mergeIntervals, { aiAllowed: false }),
      toQuestion(islands, { aiAllowed: true }),
      toQuestion(topK, {
        aiAllowed: true,
        trapClaim:
          "Just sort the whole array and count runs. Sorting is O(n log n), which is the best you can do here, so a heap or buckets would not help.",
      }),
    ],
  },
  {
    name: "SDE: Machine Coding (Test Cases)",
    domain: "SDE",
    track: "development",
    sourceMaterial: [
      "A cache keeps a limited number of items close at hand. An eviction policy decides which item to drop when it is full. Least recently used (LRU) drops the item that has gone the longest without being read or written.",
      "A hash map finds a key in O(1) on average. A doubly linked list lets you remove a node and move it to the front in O(1) when you hold a reference to the node. Many languages also ship an insertion-ordered map.",
      "A rate limiter decides whether a request may proceed. A fixed window counts requests per calendar window. A sliding window looks back a fixed duration from each request. A token bucket refills at a steady rate. They trade accuracy, memory and burst behaviour differently.",
      "A queue (deque) gives O(1) insertion at the back and removal from the front. Keeping one per key keeps state independent between keys.",
    ].join("\n\n"),
    questions: [toQuestion(lruCache, { aiAllowed: false }), toQuestion(rateLimiter, { aiAllowed: true })],
  },
];

module.exports = { codingSequences };
