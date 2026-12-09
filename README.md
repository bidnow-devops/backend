# Coffee Corner — Backend

The Coffee Corner API: the drinks menu and orders. **NestJS 11** on Node 22, served under `/api`.

| Endpoint                                    | Purpose                                                                                     |
| ------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `GET /api/menu`                             | list of drinks                                                                              |
| `POST /api/orders` `{"itemId": "espresso"}` | place an order                                                                              |
| `GET /api/healthz`                          | liveness: the process is up (Kubernetes probe, ALB health check)                            |
| `GET /api/readyz`                           | readiness: can save orders (503 if the database is unreachable)                             |
| `GET /api/version`                          | `{"api_contract_version": "<api-contract-version file>"}`, checked by the deploy smoke test |
| `GET /api/health`                           | kept for older clients                                                                      |

Orders are stored in **Postgres** (table `orders`, created on first use) when `DB_CONFIG_DIR` or
`DATABASE_URL` is set: dev and staging use a Postgres pod on their server, prod uses AWS RDS.
Every replica shares the database, so the API runs several replicas and survives losing a pod
or a server; ids come from a Postgres sequence, so they never collide.
Without either variable, orders go to a JSON file (`ORDERS_FILE`): local development and tests,
one replica only.

On the servers, connection settings come from the mounted Secret `db` (`DB_CONFIG_DIR`, one file
per key: `host`, `port`, `database`, `user`, `password`, and `ca.pem` for verified TLS to RDS).

## Run it locally

```bash
npm ci
npm run start:dev      # http://localhost:3000/api/menu
```

| Command                     | What it does                                                                                       |
| --------------------------- | -------------------------------------------------------------------------------------------------- |
| `npm test`                  | build, then unit + integration + platform-endpoint tests (Postgres tests need `TEST_DATABASE_URL`) |
| `npm run lint`              | ESLint                                                                                             |
| `npm run format:check`      | Prettier check (`npm run format` fixes)                                                            |
| `docker build -t backend .` | production image, non-root                                                                         |

| Env var         | Default                 |                                                                         |
| --------------- | ----------------------- | ----------------------------------------------------------------------- |
| `PORT`          | `3000`                  | Kubernetes sets `8080`                                                  |
| `DB_CONFIG_DIR` | unset                   | directory with `host`, `port`, `database`, `user`, `password`, `ca.pem` |
| `DATABASE_URL`  | unset                   | e.g. `postgres://postgres:test@127.0.0.1:5433/postgres` (local)         |
| `ORDERS_FILE`   | `/app/data/orders.json` | used only without a database                                            |
| `CORS_ORIGIN`   | unset (CORS off)        | comma-separated origins, e.g. `http://localhost:5173`                   |

## API contract version

`api-contract-version` holds the version of the HTTP API this code implements. Bump it when the API
changes in a way the frontend must know about. CI sends it with the staging release, and the deploy
smoke test fails if the running backend serves a different version.

## CI/CD (`.github/workflows/ci.yml`)

```text
pull request / push to main
  ├─ Secret scan   gitleaks over the full git history
  ├─ Validate      npm ci, lint, format check, npm audit, tests
  └─ Image         docker build, Trivy: secrets in the image = fail, vulnerabilities = report
main only, after all three pass:
  ├─ push the image to ECR (app-backend), tagged sha-<commit>
  ├─ infra: deploy-dev            -> be-dev
  └─ infra: staging-release PR    -> staging after a human merges it, then prod via releases/prod.yaml
```

This repo never deploys anything itself: [`infra`](https://github.com/bidnow-devops/infra) does.
AWS access uses OIDC (no stored keys). The role `gha-ecr-push-backend` trusts only `main` of this repo.

**Settings this repo needs** (Settings -> Secrets and variables -> Actions):

| Kind     | Name                       | Value                                      |
| -------- | -------------------------- | ------------------------------------------ |
| Variable | `AWS_ACCOUNT_ID`           | the AWS account id                         |
| Variable | `DISPATCH_APP_ID`          | App ID of the `bidnow-dispatch` GitHub App |
| Secret   | `DISPATCH_APP_PRIVATE_KEY` | that App's private key                     |

**Before your first commit:** `pre-commit install` (blocks commits that contain secrets).
