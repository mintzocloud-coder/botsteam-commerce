# BLOCKED_INTEGRATIONS.md — Autonomous Commerce V2

Source: Blueprint v2 §64. Status: 2026-11-08 (Wave 0066; state
total 672, migrations 66).

Promoted from `PROVIDER_GATES.md` (the per-provider authorization
rules: OAuth/PKCE > API token > MCP > B2B EDI/SFTP > authorized
feed > permitted browser assist; never bypass CAPTCHA/OTP/2FA/
anti-bot). That file remains the gate rulebook; this file is the
§64-named register of what is actually blocked right now, with the
exact owner action that unblocks each one. Nothing below is
configured. Credential values go to the secrets manager through
the approved console — never chat, markdown, GitHub issues or
screenshots.

## Verification basis

- Read `PROVIDER_GATES.md` (28 lines, status 2026-11-07: all gates
  UNCONFIGURED), `INTEGRATION_MATRIX.md`, `ADS_HUB.md` §3, and the
  wave-0065 close record (`FEATURE_MATRIX.md` amendment) on
  2026-11-08. Statuses below are the current verified state, not
  the 7 Nov snapshot: staging exists now, but no live external
  account has been connected since.

## Blocked register

| Integration | Status | Owner action that unblocks it | If unavailable |
|---|---|---|---|
| PSP test keys — Razorpay / Stripe (P3-04) | BLOCKED_EXTERNAL | Authorized PSP account vault hookup (test keys + webhook secret) | Mock contract tests only; checkout test mode only; no payment test-mode matrix in the browser |
| PSP live onboarding + bank/settlement | BLOCKED_EXTERNAL | PSP production approval + explicit go-live permission | Staging only |
| First eligible supplier authorization (ANY vendor) | BLOCKED_EXTERNAL | Owner connects one documented account (OAuth/API key/approved login), relevant scopes | Provider simulator only; no live claims; all live supplier adapters NOT_STARTED |
| Supplier funding/payment authority (per vendor) | BLOCKED_EXTERNAL | Owner authorizes each payment/wallet method + strict per-order/day/month limits | No-charge test mode; purchases held |
| Supplier lane/carrier/return/blind-shipping agreement | BLOCKED_EXTERNAL | Verify country/currency/warehouse/SLA/packaging/returns per vendor | Hold that offer/market |
| Meta Ads account link | BLOCKED_EXTERNAL | Harshal links the Facebook account (live check failed `FACEBOOK_ACCOUNT_LINK_REQUIRED`) | Meta stays `reporting_only`/manual in the Ads Hub, never `full_api` |
| Google Merchant Center / Search Console | NOT_CONFIGURED | Owner links the accounts | Registry rows only; no live check |
| Amazon SP-API / Amazon Ads | BLOCKED_EXTERNAL | SP-API approval + credentials; Ads account | Registry rows only; no live call exists behind the `"Ads"` scope string |
| Agentic webhook signing secret | NOT_PROVISIONED (staging) | Provision `AGENTIC_WEBHOOK_SECRET` on staging | Signed order webhooks pending on staging |
| Email/SMS sending provider | NOT_STARTED | Sender verified, lawful messaging basis | Notifications stay QUEUED (`queueNotification`); email preview/log only |
| Model/media/voice provider accounts | PARTIAL | Provider keys, permitted model, usage budget | Deterministic local fixtures; Azure OpenAI key rejected 401 on reconnect (reconnect requested) |
| Google/Meta/TikTok ad accounts (paid marketing) | BLOCKED_EXTERNAL | Official API access + campaign budget | Ads remain OFF; Ads Hub providers are `registry_only` except `test` (`full_api`) and Meta (`reporting_only`) |
| Registered merchant entity / tax/legal per country | NOT_STARTED | KYC/business verification; reviewed tax, returns, product, privacy terms per market | Checkout test mode only; country disabled |
| Domain ownership + DNS (real store publish) | NOT_STARTED | Domain verification, brand choice | Preview domain only, noindex |
| Customer support contact / returns address | NOT_STARTED | Genuine support + return handling | Store not publicly launched |
| Production monitoring / incident contact | NOT_STARTED | Alert recipient, escalation arrangement | No unattended public go-live |
| Consumer privacy/retention legal review | NOT_STARTED | Entity- and market-specific review | No public data collection launch |
| Cloud SQL backup fix (Amazon Seller project, separate thread) | BLOCKED_EXTERNAL | Owner's yes (outside the 329 scope) | Backups stay as they are on that project |
| Flipkart app secret (separate project) | BLOCKED_EXTERNAL | Owner supplies the secret from the Vault copy | No code exchange on that project |

## Rules

- Never ask for all accounts at once; request only the next
  blocked prerequisite (master plan §28).
- Never represent a supplier API as connected until authenticated
  and verified end-to-end. No row here is "connected" without
  live proof.
- A blocked integration is a fact about accounts and keys, not
  about code: the PSP test adapter, the supplier test adapter,
  and the Ads Hub `test` provider are VERIFIED (local/sandbox)
  and are the only verified live paths.
