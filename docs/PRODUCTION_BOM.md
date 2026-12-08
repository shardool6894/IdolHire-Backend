# IdolHire: Production Bill of Materials (BOM), India, rupee pricing

Prepared 7 Dec 2026. Reference cloud: **AWS Mumbai (ap-south-1)**, which keeps candidate data in India and is the closest to candidates.

## How the site runs
- **Always on:** the website, sign-in, candidate profiles and resume uploads, and recruiter dashboards, resume downloads and result analysis.
- **Test window only (a few hours at a time):** the test portal at full capacity, the code runner, the AI service and a bigger database. These are switched on shortly before a test opens and off again once grading has finished. Each assessment can already be given an open and close time in the app, so the portal itself stays closed outside the window.
- Paying for the big machines only during the window cuts the monthly bill by roughly 80–90% compared with running everything 24/7.

## Assumptions (change these and every number below scales)
| Assumption | Value |
|---|---|
| Exchange rate | **₹95 per US$**. Sources disagreed (₹84–96); the latest dated figures I found were ₹94.7 (May 2026) and ₹96.5 (July 2026). Re-check on the day of purchase |
| Hours in a month | 730 |
| Peak load per test event | up to 10,000 candidates at once; about a third take the coding test |
| GST | 18% typically applies to Indian-billed cloud services (AWS India invoices in rupees). Whether it applies to MongoDB, Vercel and Groq depends on how your company is registered and billed, so ask your CA. Figures below are **before GST** |
| Price status | *(quoted)* = vendor's published list price. *(estimate)* = my planning figure. Several quoted AWS prices are from a third-party price tracker or US-region lists; Mumbai rates can be somewhat higher. Confirm in the AWS and Atlas calculators before approval |

## 1. Always-on baseline (monthly)

| Component | Specification | Rate | Monthly (₹) |
|---|---|---|---|
| Frontend hosting | Vercel Pro, CDN, 1 TB transfer included | $20 per seat *(quoted)* | 1,900 |
| Database | MongoDB Atlas **M10** (2 GB RAM, 10 GB storage, replica set) | $0.08/h *(quoted, US list)* | 5,550 |
| API servers | 2 × AWS t3.medium (2 vCPU, 4 GB) for availability | $0.0448/h each *(quoted)* | 6,215 |
| Load balancer + HTTPS | AWS Application Load Balancer, light traffic | $0.0225/h plus usage *(quoted, US)* | 1,940 |
| Redis | AWS ElastiCache t4g.small (rate limits, grading queue; eviction off) | about $0.0256/h *(quoted, US)* | 1,775 |
| Disks | 2 × 30 GB SSD | *(estimate)* | 570 |
| DNS, outbound traffic, email (SES), monitoring on free tiers, secrets | | *(estimate)* | 950 |
| Domain (.in / .com) | | ₹600–1,500 per year *(estimate)* | 85 |
| **Always-on total** | | | **about ₹19,000, plus GST (about ₹22,000)** |

Resume files (up to 5 MB each) are stored inside MongoDB for now. About 1,500 resumes of 5 MB reach the 10 GB of M10. Plan to move to object storage (S3) or the next Atlas tier before the volume grows; S3 is deferred by product decision.

## 2. Test-window add-on (billed per hour, only while on)

| Component | Specification | Rate per hour | Per hour (₹) |
|---|---|---|---|
| Extra API servers | 4 × AWS c6i.large (2 vCPU, 4 GB; sustained CPU for password hashing) | 4 × $0.085 *(quoted)* | 32 |
| AI service | 2 × AWS c6i.large | 2 × $0.085 *(quoted)* | 16 |
| Code runners (Judge0) | 3 × AWS c6i.2xlarge (8 vCPU, 16 GB), separate hosts, privileged Docker | 3 × $0.34 *(quoted)* | 97 |
| Database scaled up | Atlas M10 to **M30** for the window (extra over M10) | $0.54 − $0.08 *(quoted, US list)* | 44 |
| Load balancer usage at peak | extra capacity units | about $0.5 *(estimate)* | 48 |
| **Total while the window is on** | | about $2.49 per hour | **about ₹237 per hour** |

**One full-scale test event** (30 minutes before + 3 hours of testing + 30 minutes after): about **₹950** of infrastructure. Grading can run on for hours after submissions because of AI rate limits; keeping one API and one AI server up for up to 8 extra hours adds about ₹130.

## 3. AI provider (Groq, billed in US dollars)
| Item | Detail |
|---|---|
| Plan | Paid Developer tier needed (free tier is 8,000 tokens/minute) |
| Price | gpt-oss-120b about $0.15 per million input and $0.60–0.75 per million output tokens; one tracker reports a recent price rise. **Confirm at groq.com/pricing** |
| Use | about 27,000 tokens per candidate *(estimate)* |
| **Cost per 10,000-candidate event** | **about ₹4,750–14,250** *(estimate)*; about ₹475–1,425 for 1,000 candidates |
| Payment | needs an internationally enabled card |
| **Throughput limit** | The Developer tier is reported at about 250,000 tokens per minute. Grading 10,000 candidates then takes **about 8 hours** if everyone submits together. Options: stagger start times, use the smaller 20b model for grading (separate quota), or ask Groq for a higher limit |

## 4. Monthly scenarios

| Scenario | Always-on | Window infrastructure | Groq | Total before GST |
|---|---|---|---|---|
| Quiet month (no test) | ₹19,000 | 0 | 0 | **about ₹19,000** |
| 1 full-scale event (10,000 candidates) | ₹19,000 | ₹1,080 | ₹4,750–14,250 | **about ₹24,800–34,300** |
| 4 full-scale events | ₹19,000 | ₹4,300 | ₹19,000–57,000 | **about ₹42,000–80,000** |
| 4 small events (1,000 candidates each; 1 API, 1 AI, 1 runner for 4 hours at about ₹50/hour) | ₹19,000 | ₹800 | ₹1,900–5,700 | **about ₹21,700–25,500** |

Compare: running the full-scale set-up 24/7 would cost roughly ₹95,000–1,70,000 per month before AI usage.

## 5. Operational needs
- **Switch on and off:** use AWS scheduled scaling (or a scheduled GitHub Action) to start the extra servers about 30 minutes before a test and stop them after grading drains. Raise the Atlas tier to M30 before the window and drop it afterwards. Someone must own this schedule.
- **Always check before opening a test:** AI service, code runners and Redis are up, and the grading queue is empty. The grading queue is stored in Redis, so jobs wait if a service is briefly down, but they give up after a few retries.
- **Not yet verified:** nothing has been load-tested on real servers. The number of API servers, runners and the M30 choice may change after that test (about one day of the window prices above).

## 6. Decisions needed from the product manager
1. Approve AWS Mumbai (or ask for quotes from an Indian provider such as E2E Networks) and the ₹95/US$ planning rate.
2. How often and how large the test events are (drives sections 2 to 4).
3. Groq plan and how to handle the grading throughput limit (section 3).
4. Whether to move resumes to object storage now or at about 1,000 resumes.
5. Retention period for results, resumes and proctoring data, and a privacy notice (resumes and proctoring data are personal data under India's DPDP Act, 2023).
6. Domain names and who holds the cloud, Atlas, Groq and Vercel accounts and the international card.

## 7. Engineering work still open before go-live
Rotate leaked secrets; set production configuration (origins, cookie domain, proxy, frontend API address, content-security policy); browser test of new features; load test on the real servers; run the one-off resume migration and index build; measure code-runner capacity on Linux; set up alerts and confirm Atlas backups.

## 8. Sources
- AWS EC2 Mumbai on-demand rates, third-party tracker: [c6i.large](https://www.doit.com/compute/spot/ap-south-1/c6i.large), [c6i.2xlarge](https://www.doit.com/compute/spot/ap-south-1/c6i.2xlarge), [t3.medium](https://www.doit.com/compute/spot/ap-south-1/t3.medium)
- [MongoDB Atlas pricing](https://www.mongodb.com/pricing.md) (M10 $0.08/h, M20 $0.20/h, M30 $0.54/h; Mumbai rate to be confirmed in the [Atlas calculator](https://www.mongodb.com/pricing/calculator))
- [AWS ElastiCache pricing](https://aws.amazon.com/elasticache/pricing/) and [Application Load Balancer pricing](https://aws.amazon.com/elasticloadbalancing/pricing/) (US-region figures used; Mumbai to be confirmed)
- [Groq pricing](https://groq.com/pricing), [flexprice listing](https://flexprice.io/pricing-index/groq), [PricingSaaS report](https://pricingsaas.com/news/article/groq-raised-gpt-oss-120b-and-20b-token-prices)
- [Vercel pricing](https://vercel.com/pricing)
- Exchange rate: [Wise USD to INR](https://wise.com/in/currency-converter/usd-to-inr-rate), [BankBazaar](https://www.bankbazaar.com/currency-exchange/usd-to-inr.html)
