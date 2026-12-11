# IdolHire: Lean Production BOM (low-cost option), India, rupees

Prepared 11 Dec 2026. This is the cheaper alternative to `PRODUCTION_BOM.md`. Same product, a smaller always-on footprint, and test capacity that is sized to each event and paid for by the hour.

## What changed from the first BOM
| Area | First BOM | Lean BOM | Trade-off |
|---|---|---|---|
| Frontend | Vercel Pro | Cloudflare Pages, free | Needs the security headers moved from `vercel.json` to a `_headers` file (small change). Vercel's free plan is for non-commercial use only, so it is not an option |
| Database, always on | Atlas M10 | Atlas **Flex** (capped at about 100 operations/second) | Fine for profiles, resumes and recruiter browsing. It must not run a live test |
| Servers, always on | 2 API servers + load balancer + managed Redis | **1 server** running the API, Redis and the web proxy together | No redundancy: if it goes down, the site is down until it restarts |
| Test capacity | One fixed full-scale set-up | Sized per event: 1,000 / 3,000 / 10,000 candidates | You choose the size before each event |
| AI grading | 120b model, uncapped context | Smaller 20b model for grading and a cap on follow-ups (see section 4) | A little less grading depth |

## Assumptions
| Item | Value |
|---|---|
| Exchange rate | **₹95 per US$** (sources ranged from ₹84 to ₹96) |
| GST | 18% on top for Indian-billed services; ask your CA about Atlas, Groq and Cloudflare |
| Price status | *(quoted)* = published list price. *(estimate)* = my planning figure. AWS Mumbai rates are from a third-party tracker or US lists and must be confirmed in the AWS calculator |

## 1. Always-on baseline (monthly)
| Component | Specification | ₹ per month |
|---|---|---|
| Frontend | Cloudflare Pages, free plan | 0 |
| Database | MongoDB Atlas **Flex**: $0.011/hour, capped at $30/month, 5 GB, about 100 operations/second *(quoted)* | 760–2,850 (use 1,500) |
| Server | One 4 GB / 2 vCPU server (AWS Lightsail about $24/month, Mumbai includes half the usual data transfer) *(estimate)* | 2,280 |
| Backups, DNS, email, monitoring (free uptime checks) | | 300 |
| Domain | | 85 |
| **Total** | | **about ₹4,500, plus GST (about ₹5,300)** |

Compare: the first BOM's always-on cost was about ₹19,000.

Atlas Flex limits: 5 GB total. Resumes are stored in the database, so a few thousand resumes of normal size (under 1 MB) fit; if candidates upload many 5 MB files, plan for S3 or the M10 tier earlier.

## 2. Test-window add-on (per hour, only while the window is on)
The window starts about 30 minutes before the test and ends after grading finishes. Pick the size before each event.

| Event size | Extra servers | Database during the window | Per hour | Typical 5-hour window |
|---|---|---|---|---|
| Up to **1,000** candidates | 1 × c6i.large (API + AI) = ₹8, 1 × c6i.2xlarge for code running = ₹32 | Atlas M10, ₹8 | **about ₹56** | **about ₹280** |
| Up to **3,000** candidates | 2 × c6i.large API = ₹16, 1 × c6i.large AI = ₹8, 2 × c6i.2xlarge for code running = ₹65 | Atlas M20, ₹19 | **about ₹110** | **about ₹550** |
| Up to **10,000** candidates | as in the first BOM: 4 API + 2 AI + 3 code runners | Atlas M30, ₹51 | **about ₹237** | **about ₹1,200** |

Server rates are the Mumbai on-demand figures from the first BOM *(quoted, third-party tracker)*; Atlas rates are US list *(quoted)*. The big surprise is that servers are cheap. The real cost of an event is the AI provider (section 3).

Atlas Flex can be upgraded to M10 or higher for a window. Check in the Atlas console that you can also move back down to Flex afterwards. If not, run M10 all the time (about ₹5,550 a month) and the baseline becomes about ₹8,500.

## 3. AI provider (Groq, billed in dollars)
| Item | Detail |
|---|---|
| Plan | Paid Developer tier (free tier is 8,000 tokens/minute and cannot grade a real test) |
| Cost per candidate, 5 written questions | about ₹0.5–1.4 on the 120b model *(estimate)*; roughly half that on the 20b model, which should be confirmed on groq.com/pricing |
| Grading speed limit | about 250,000 tokens per minute reported. 1,000 candidates take about **50 minutes** to grade, 3,000 about **2.5 hours**, 10,000 about **8 hours** (5-question test) |
| Payment | needs an internationally enabled card |

Follow-ups raise this a lot (about 2.5 times the tokens for 10 questions, 6.5 times for 25), because every follow-up is another AI call with a longer prompt. See section 4.

## 4. Ways to cut the bill further (engineering changes)
1. **Grade with the 20b model.** Cuts the Groq bill by about half and uses a separate quota.
2. **Cap the history sent with each grading call** to the last 3 earlier questions. Removes the fast growth in prompt size on long tests.
3. **Cap follow-ups** (for example 2 per question, 10 follow-ups per test) until Groq limits are higher.
4. **Keep the event size honest.** Run 3,000-candidate batches in two slots instead of one 10,000 event if the exam does not need everyone at the same minute.

## 5. Monthly scenarios (before GST)
| Scenario | Always-on | Window servers | Groq (120b) | Total |
|---|---|---|---|---|
| Quiet month | 4,500 | 0 | 0 | **about ₹4,500** |
| 4 events of 1,000 candidates | 4,500 | 1,100 | 1,900–5,700 | **about ₹7,500–11,300** |
| 4 events of 3,000 candidates | 4,500 | 2,200 | 5,700–17,100 | **about ₹12,400–23,800** |
| 1 event of 10,000 candidates | 4,500 | 1,200 | 4,750–14,250 | **about ₹10,500–20,000** |
| First BOM, 1 event of 10,000 | 19,000 | 1,080 | 4,750–14,250 | about ₹24,800–34,300 |

Switching grading to the 20b model should bring the Groq column down by roughly half. Groq figures are for 5-question tests. Multiply by about 2.5 to 6.5 for follow-up-heavy tests unless the caps in section 4 are applied.

## 6. Risks of the lean option
- **One always-on server.** If it fails, the site is down until it is restored. Take a daily snapshot and keep a restore note. The test window servers add redundancy during events.
- **Atlas Flex is not for live tests.** It is capped at about 100 operations/second, so upgrade before each event.
- **Server and database figures not verified.** The Lightsail and ElastiCache-free design uses my planning prices. Confirm in the AWS and Atlas calculators.
- **Nothing is load-tested.** Window sizes are estimates until a real test runs. Budget about one window day to measure and adjust.
- **Cloudflare Pages needs a small frontend change** (headers file, API origin in the security policy).
- **People still own the schedule** that switches window servers and the Atlas tier on and off.

## 7. Decisions needed
1. Typical and maximum event size (this picks the window size in section 2).
2. Approve the single-server baseline and its downtime risk.
3. Groq plan, 20b model for grading, and a follow-up cap.
4. Resume storage: stay in the database or add S3 once resumes pass about 3,000.
5. Retention and a privacy notice (resumes and proctoring data are personal data under India's DPDP Act, 2023).
6. Who owns the cloud, Atlas, Groq and Cloudflare accounts and the international card.

## Sources
- [MongoDB Atlas pricing](https://www.mongodb.com/pricing.md) and [Atlas Flex costs](https://www.mongodb.com/docs/atlas/billing/atlas-flex-costs.md)
- [AWS Lightsail pricing](https://aws.amazon.com/lightsail/pricing) and [Lightsail data transfer](https://docs.aws.amazon.com/lightsail/latest/userguide/amazon-lightsail-faq-data-transfer-allowance.html)
- [Cloudflare Pages limits](https://developers.cloudflare.com/pages/platform/limits)
- [E2E Networks pricing](https://www.e2enetworks.com/pricing) (an Indian-provider option to quote)
- EC2 Mumbai rates, Groq and exchange-rate sources as listed in `PRODUCTION_BOM.md`
