# Commerce staging — Terraform IaC (Wave 0066)

## Why Terraform

The staging deployment (two Cloud Run services, Cloud SQL, secrets)
was built with imperative `gcloud` commands and exists nowhere as a
single source of truth. Terraform makes it declarative: `terraform
plan` shows drift before it becomes an outage, and the next person
can read what staging is supposed to be instead of reconstructing
it from shell history. Nothing in this module is specific to a
single deploy — the images are variables, the secrets are entries
without values.

## Layout

- `main.tf` — Cloud Run services (storefront + api, `asia-south1`),
  public invoker bindings, Cloud SQL PostgreSQL 16 (`db-f1-micro`,
  `ENTERPRISE` edition — the `ENTERPRISE_PLUS` default rejects
  shared-core tiers), backups on with point-in-time recovery and 7
  days retained, three Secret Manager secret entries, deployer
  service account + IAM.
- `variables.tf` — inputs. Images default to placeholders; pass the
  real built image at plan/apply time.
- `outputs.tf` — service URLs, instance connection name, deployer
  service-account email, secret ids.

## Use (plan-only)

```sh
cd infra/terraform
terraform init
terraform plan -var project_id=<gcp-project>
```

**Never `terraform apply` without the owner's explicit yes.**
Applying creates real GCP resources and can replace the running
staging services. `plan` is safe to run any time; `apply` is not
part of this wave.

## Secrets

Secret *values* are never in these files and never in variables:
the three `google_secret_manager_secret` resources are entries
only. Provision values out of band
(`gcloud secrets versions add <id> --data-file=...`) — a secret
entry with no version is an explicit "not yet provisioned" state,
never a placeholder value. The database password, PSP webhook
secret, and agentic webhook secret are the three entries.

## Local validation status

`terraform` is **not installed** on this machine, so `terraform fmt`
and `terraform validate` could **not** be run locally (and the
binary was deliberately not installed for this task). Run both
before the first plan on a machine with Terraform >= 1.5:

```sh
terraform fmt -check
terraform validate
```
