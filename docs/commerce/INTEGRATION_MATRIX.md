# INTEGRATION_MATRIX.md — providers, capabilities, status

Source: Master Spec §18, §25. Status: 2026-11-07 (P3-03 TESTED).
Rule (spec §0): never represent a supplier API as connected until
authenticated and verified end-to-end. No row here is "connected"
without live proof.

## PSP (payments) — master plan P3
| Provider | Capability | Status | Evidence |
|---|---|---|---|
| Test adapter (`test`) | createCheckoutSession, verifyCallbackSignature, queryPayment, capturePayment, refundPayment, queryRefund, listSettlements ([]) | VERIFIED (local) | P3-01: 15-check conformance + 3 tests on real PG; P3-03: 14 webhook tests |
| Razorpay | all 7 methods + webhooks | BLOCKED_EXTERNAL | Needs test keys — owner: "keys baad me" (7 Nov 13:28 IST). P3-04 |
| Stripe | all 7 methods + webhooks | BLOCKED_EXTERNAL | Same as Razorpay. P3-04 |

## Suppliers — master plan P4 (all BLOCKED_EXTERNAL on the first supplier account)
| Provider | Capability | Status |
|---|---|---|
| CJdropshipping | catalog, pricing, stock, order, tracking | NOT_STARTED (P4-01–P4-13 is the CJ example track) |
| Doba / Printful / Printify / BigBuy / HyperSKU / EPROLO / Zendrop | per-provider adapter | NOT_STARTED (P4-14–P4-36) |
| DSers / AutoDS / AliExpress | official/approved workflows only | NOT_STARTED — gating review first; never assume support |
| Syncee / Spocket / Modalyst / Wholesale2B / Inventory Source | discovery | NOT_STARTED |
| Generic CSV / SFTP / EDI feed | import/export connector | NOT_STARTED |
| Private supplier APIs / 3PL | per-supplier adapter | NOT_STARTED |

Capability states used at build time: `not_supported`, `planned`,
`sandbox`, `connected`, `verified`, `degraded`, `disconnected`.
No supplier is `connected` or `verified` today.

## Other integrations
| Integration | Status |
|---|---|
| GitHub (repo + CI) | VERIFIED — private repo, CI green through P3-03 |
| Google Cloud (deploy target) | NOT_STARTED — no staging/prod provisioned |
| Email provider (transactional / journeys) | NOT_STARTED |
| Ads (Google / Meta / TikTok / Pinterest) | NOT_STARTED (P7) |
| Analytics (Search Console, feeds) | NOT_STARTED (P5) |
| ChatGPT plugin (Amazon Seller — separate project) | Live, separate repo — NOT part of this platform |

## Provider gates (detail)
See `PROVIDER_GATES.md` for the per-provider authorization rules
(OAuth/PKCE > API token > MCP > B2B EDI/SFTP > authorized feed >
permitted browser assist; never bypass CAPTCHA/OTP/2FA/anti-bot).
