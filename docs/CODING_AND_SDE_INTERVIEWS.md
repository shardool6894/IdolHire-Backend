# Test-case coding questions and the SDE interview tracks

## What was added

**Coding questions judged by test cases** (HackerRank / LeetCode style) for SDE interviews.

Candidate experience on a coding stage:
- Problem statement, 2-3 **sample cases** (input and expected output), starter code per language (Python, JS, Java, C++).
  The starter already parses stdin, so the candidate writes the function/class.
- **Run sample tests**: per-case Passed / Wrong answer / Time limit / Runtime error / Compilation error, with
  input / expected / their output for failing samples. **Custom input** runs the code on any stdin.
- **Submit** (final, as before): runs every case including hidden ones. Only verdicts are shown for hidden cases.
  The score is the test result; no AI call is made for these stages.

Scoring (0-5, same scale as other written stages): all cases pass = 5; otherwise `floor(5 x weight passed / total)`
capped at 4; compile error = 0. Rationale looks like
`Passed 7/10 test cases (sample 2/2, hidden 5/8). slowest case 312 ms. first failure: Time limit exceeded on hidden case 9.`

Recruiters see the per-case verdict strip, language, and compile errors on the result page; the coding export now
reports `N/M test cases passed`.

## How a submission flows

```
browser --Run--> POST /api/attempts/:id/run-tests  -> judge(samples)  --\
browser --Submit-> POST /api/attempts/:id/answers  -> judge(all cases) ---> codeRunner -> Judge0 (separate host)
                         (server picks the question and cases from the attempt, never from the client)
```

Hidden inputs/expected outputs are only ever read in `services/codeJudge.js`; `publicResult` and `storedResult`
strip them, and the candidate payload (`questionsForCandidate`) only includes samples.

## Files

Backend: `services/codeRunner.js` (limits, batch API, production guard), `services/codeJudge.js` (verdicts, scoring),
`models/questionSequence.js` (`coding`, `track`), `models/attempt.js` (`testResults`), `controllers/attempts.js`,
`routes/attempts.js`, `scripts/codingProblems.js` + `scripts/seed.js`, `deploy/judge0/*`, `test/codeJudge.test.js`.
Frontend: `candidate/CodingPanel.jsx`, `candidate/assessmentTest.jsx`, `recruiter/assessmentResult.jsx`.

Seeded (run `npm run seed`): **SDE: DSA Coding Challenges (Test Cases)** (Two Sum, Valid Brackets, Merge Intervals |
Islands, Top-K) and **SDE: Machine Coding (Test Cases)** (LRU Cache | Rate Limiter). Expected outputs are computed by
reference solutions at seed time and were cross-checked against independent Python solutions.

## Adding a problem

Add an object to `scripts/codingProblems.js`: `prompt`, `guidance`, `solve(input) -> expected output`, `tests()`
(mark 2-3 `sample: true`; include edge cases and one large case that breaks the naive solution), and `starter`
for each language. Keep a test input under ~1 MB and a problem to <= 20 cases.

## SDE tracks (what the model is ready for)

`QuestionSequence.track` is `dsa | development | system-design`. Recruiters still pick type "SDE", then a sequence;
the track says which round it is.

| Track | Status | Notes |
|---|---|---|
| `dsa` | Built | Function-style problems, hidden tests, big-input cases. |
| `development` (machine coding / low-level design) | Built on the same engine | Class-based problems driven by an operation list on stdin (LRU Cache, Rate Limiter). Hidden tests check behaviour and speed. Rubric points (separation of concerns, extensibility) go in `guidance` for the recruiter. |
| `system-design` | Not built; shape below | Open-ended, graded by the existing AI scorer. |

### System design: proposed shape (small change on top of what exists)

A system design interview maps well onto the existing staged flow: each stage is one step of the conversation an SDE
interviewer would have, and answers are final per stage.

1. Requirements and scale estimates (functional / non-functional, QPS, storage)
2. API and data model
3. High-level architecture (components, request path, optional diagram)
4. Deep dive on one bottleneck (the question names it: hot keys, fan-out, consistency)
5. Failure modes and trade-offs ("a region goes down", "traffic grows 10x")

Proposed question fields: `design: { sections: [{ id, title, hint, maxChars }], diagram: "mermaid" | "none" }`.
Candidate UI: one box per section (+ a Mermaid text box with live preview). The answer is stored as one markdown
string with a heading per section, so `/evaluate` can score it with a rubric in `guidance` and **no AI service
contract change** is needed (the AI service owner may want to tune the prompt for design answers). The Helper already
fits a "ask the AI interviewer for a nudge" stage. No code runner is involved, so none of the sandbox rules apply.

## Known limits

- Only tested against a mock Judge0 (request shape, batching, limits, verdict mapping). Run a real submission end to
  end on your own instance before relying on it.
- Starter code, builds and the frontend were syntax-checked (Python, C++ and Java templates compiled and ran);
  the React build was not run (no `npm install` in the sandbox).
- Recruiters cannot yet author test-case questions in the UI: they pick seeded sequences. A custom override
  replaces a coding slot with a plain written question.
- Each Java/C++ test run compiles again. If submits feel slow, add Judge0 workers, or move to one run per submission
  with a driver that loops over the cases.
- Submit is final once per stage (as for other questions), not repeatable like LeetCode.
