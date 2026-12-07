# IdolHire: Production Bill of Materials (BOM)

Prepared 7 Dec 2026. Everything runs on localhost today; this lists what has to be bought, rented or set up to host it for **about 10,000 candidates taking tests at the same time**.

> **How to read the costs.** Rows marked *(quoted)* come from the vendor's own published pricing, checked on the date above. Rows marked *(estimate)* are my planning ranges for typical cloud virtual machines. Confirm all of them with the chosen provider's calculator before approving a budget. Prices change, and the region matters.

## 1. Sizing assumptions
- 10,000 candidates online in one window. Each answers about 10 questions, can ask the AI Helper, and submits once.
- Roughly a third take the coding (SDE) test. A coding submission runs up to 20 test cases.
- Measured in a local test: the API answers a typical exam request in about 20 ms; results pages return in under 150 ms. Coding runs have about 1.2 s of fixed overhead per run on a laptop; that has **not** been measured on a Linux server.
- Nothing here has been load-tested on real infrastructure yet (see section 6).

## 2. Hosted infrastructure

| # | Component | Specification | Qty | Why we need it | Monthly cost (USD) |
|---|---|---|---|---|---|
| 1 | Frontend hosting | Vercel Pro (static site, global CDN, 1 TB transfer included) | 1 seat | Serves the web app | $20 per seat *(quoted)* |
| 2 | Database | MongoDB Atlas **M30** (8 GB RAM, dedicated, replica set), same region as the API | 1 | All accounts, assessments, attempts, results, resumes | about $390 on AWS *(quoted from Atlas docs example; varies by region)* |
| 3 | API servers | Node 24, 2 vCPU / 4 GB each, Docker | 4 | The backend; login hashing is CPU-heavy at start of a test | $120–280 total *(estimate)* |
| 4 | Load balancer + HTTPS | Managed load balancer, or one small nginx VM | 1 | Spreads traffic across API servers, terminates TLS | $15–40 *(estimate)* |
| 5 | AI service | Python/FastAPI, 2 vCPU / 4 GB each, Docker. Private network only | 2 | Grading, summaries and the Helper | $60–140 total *(estimate)* |
| 6 | Code runner (Judge0) | 8 vCPU / 16 GB dedicated VM each, privileged Docker, **separate hosts from the API and database**. Includes its own Postgres and Redis | 2–3 | Runs candidate code safely. About 800 test-case runs/min per host (laptop figure) | $300–900 total *(estimate)* |
| 7 | Queue / cache | Managed Redis, 1 GB, persistence on, eviction **off** | 1 | Rate limits, grading queue (BullMQ), cache invalidation | $15–40 *(estimate)* |
| 8 | Transactional email | SMTP service (password-reset emails) | 1 | Account recovery | $0–20 *(estimate)* |
| 9 | Monitoring and alerts | Error tracking, uptime checks, log search (free tiers to start) | 1 | Know when it breaks | $0–50 *(estimate)* |
| 10 | Secrets storage | Cloud secrets manager | 1 | Keeps DB, JWT, Google and Groq keys out of files | $1–10 *(estimate)* |

**Recurring infrastructure total: roughly $1,000 to $1,800 per month** at full scale (sum of the ranges above).

## 3. Usage-based: AI provider (Groq)

| Item | Detail | Cost |
|---|---|---|
| Groq paid plan (Developer tier) | Needed. The free tier allows only 8,000 tokens/minute, which is why feedback takes about a minute today | pay-as-you-go |
| Token price | gpt-oss-120b about $0.15 per million input and $0.60–0.75 per million output tokens; the 20b model is about half that. A tracker reports a late-2026 price rise; **confirm on Groq's pricing page** | *(quoted by third parties, unconfirmed)* |
| Estimated use per candidate | about 27,000 tokens (grading about 12,000 plus Helper chat) | *(estimate)* |
| Estimated cost per 10,000-candidate cohort | about $50–150 | *(estimate)* |

**Risk to flag to the PM:** the Developer tier is reported at about 250,000 tokens per minute. Grading 10,000 candidates (about 120 million tokens) at that rate would take **around 8 hours** to finish if everyone submitted at once. Options: stagger test start times, use the smaller 20b model for grading (separate quota), or ask Groq for higher limits. This needs a decision before launch.

## 4. One-off and annual items

| Item | Notes | Cost |
|---|---|---|
| Domain name | one for the app, one API sub-domain | about $10–20 per year *(estimate)* |
| TLS certificates | free through the load balancer or Let's Encrypt | $0 |
| Google sign-in (OAuth) | free; production domains must be added in Google Cloud Console | $0 |
| CI / source hosting | GitHub (existing); Actions free tier is enough to start | $0 |
| Load test on real infrastructure | one-off engineering effort, plus a day of the servers above | engineering time |
| Later (not in this BOM) | Object storage (S3-style) for resumes; Atlas Online Archive for old results | deferred by product decision |

## 5. Cheaper pilot option (a few hundred concurrent candidates)
MongoDB Atlas **M10** (about $57/month *(quoted)*; shared CPU can slow under heavy load), 1 API server, 1 AI service, 1 Judge0 host, Redis in Docker, free monitoring tiers. Roughly **$200–400 per month**. Fine for a pilot, not for 10,000 at once.

## 6. Decisions and work still needed before go-live

**Decisions for the product manager**
1. Cloud provider and region (keep the API, database and runner in one region, close to the candidates).
2. Groq plan and how to handle the grading rate limit (section 3).
3. Budget tier: pilot (section 5) or full scale (section 2).
4. Retention period for results, resumes and proctoring data, and a privacy notice for proctoring and resumes.
5. Production domain names.

**Engineering work remaining**
1. Rotate every secret that has appeared in logs or files (database password, Google client secret, Judge0 token, JWT secret).
2. Set production configuration (`NODE_ENV`, allowed origins, cookie domain, proxy settings, frontend API address, content-security policy).
3. Commit the pending work, push, and confirm CI is green.
4. Browser test of the newest features, then a load test on the real hosts (about 4 API servers).
5. Run the one-off deployment steps: move existing resumes to GridFS, build database indexes, restart Judge0 with submission cleanup enabled.
6. Measure Judge0 capacity on a Linux host and size the number of runner hosts from the result.
7. Alerts and backups: confirm Atlas backups are on; alert on errors, slow requests and queue backlog.

## 7. Sources
- [MongoDB Atlas pricing](https://www.mongodb.com/pricing.md) and [Atlas cluster configuration costs](https://www.mongodb.com/docs/atlas/billing/cluster-configuration-costs.md) (M10 about $57/month; M30 example $0.54/hour)
- [Groq pricing](https://groq.com/pricing) and the [launch post for gpt-oss pricing](https://groq.com/blog/day-zero-support-for-openai-open-models); late-2026 changes and rate limits from [Groq pricing index (flexprice)](https://flexprice.io/pricing-index/groq) and [PricingSaaS](https://pricingsaas.com/news/article/groq-raised-gpt-oss-120b-and-20b-token-prices)
- [Vercel pricing](https://vercel.com/pricing) and [Pro plan docs](https://vercel.com/docs/plans/pro-plan) (1 TB transfer; whether the first seat is free is unclear in the sources, so confirm on an invoice)
