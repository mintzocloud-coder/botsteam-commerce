# Provider Gates — external accounts / credentials / legal

Nothing below is configured. Each gate lists the exact owner action needed
when it becomes the next blocker (master plan §28). Never ask for all
accounts at once; request only the next blocked prerequisite. Credential
values go to the secrets manager through the approved console — never chat,
markdown, GitHub issues or screenshots.

| Dependency | When needed | Owner action / evidence | If unavailable |
|---|---|---|---|
| GitHub repo + CI | P0 | This repo (created 2026-11-07) | Patch/export only |
| Cloud hosting + billing | P8 staging/prod | Connect project, confirm approved budget | Local/CI only |
| Domain ownership + DNS | Real store publish | Domain verification, brand choice | Preview domain only, noindex |
| Registered merchant entity | Checkout/market enable | KYC/business verification with PSP/advisor | Checkout test mode only |
| Tax/legal per country | Market launch | Reviewed tax, returns, product, privacy terms | Country disabled |
| PSP account/API test keys, webhook secret | P3 | Authorized PSP account vault hookup | Mock contract tests only |
| PSP live onboarding + bank/settlement | Real checkout | PSP production approval + explicit go-live permission | Staging only |
| First eligible supplier authorization (ANY vendor) | P4 | Owner connects one documented account (OAuth/API key/approved login), relevant scopes | Provider simulator only; no live claims |
| Supplier funding/payment authority (per vendor) | Real supplier payment | Owner authorizes each payment/wallet method + strict per-order/day/month limits | No-charge test mode; purchases held |
| Supplier lane/carrier/return/blind-shipping agreement | Product publication | Verify country/currency/warehouse/SLA/packaging/returns per vendor | Hold that offer/market |
| Model/media/voice provider accounts | P6/P7 | Provider keys, permitted model, usage budget | Deterministic local fixtures |
| Email/SMS sending domain + consent policy | Real notifications | Sender verified, lawful messaging basis | Email preview/log only |
| Google/Meta/TikTok ad accounts | Paid marketing | Official API access + campaign budget | Ads remain OFF |
| Consumer privacy/retention legal review | Public traffic/analytics | Entity- and market-specific review | No public data collection launch |
| Customer support contact/returns address | Public store launch | Genuine support + return handling | Store not publicly launched |
| Production monitoring/incident contact | Real traffic | Alert recipient, escalation arrangement | No unattended public go-live |

**Current status (2026-11-07):** all gates UNCONFIGURED. First expected owner ask: PSP test account (at P3) and one supplier account (at P4) — not now.
