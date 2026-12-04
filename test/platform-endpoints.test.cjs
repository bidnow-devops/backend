// Endpoints the Kubernetes platform (infra repo) relies on:
//   /api/healthz  liveness/startup probe and ALB health check
//   /api/readyz   readiness probe and smoke test
//   /api/version  smoke test compares api_contract_version with releases/*.yaml
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { after, before, test } = require("node:test");
const { NestFactory } = require("@nestjs/core");
const { AppModule } = require("../dist/app.module");

let app;
let baseUrl;
let directory;
const previousFile = process.env.ORDERS_FILE;

before(async () => {
  directory = await mkdtemp(join(tmpdir(), "coffee-api-platform-"));
  process.env.ORDERS_FILE = join(directory, "orders.json");
  app = await NestFactory.create(AppModule, { logger: false });
  app.setGlobalPrefix("api");
  await app.listen(0, "127.0.0.1");
  baseUrl = await app.getUrl();
});

after(async () => {
  await app?.close();
  if (previousFile === undefined) delete process.env.ORDERS_FILE;
  else process.env.ORDERS_FILE = previousFile;
  await rm(directory, { recursive: true, force: true });
});

test("GET /api/healthz returns 200 ok", async () => {
  const res = await fetch(`${baseUrl}/api/healthz`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: "ok" });
});

test("GET /api/readyz returns 200 ok", async () => {
  const res = await fetch(`${baseUrl}/api/readyz`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: "ok" });
});

test("GET /api/version serves the contract version from the api-contract-version file", async () => {
  const expected = readFileSync(
    join(__dirname, "..", "api-contract-version"),
    "utf8",
  ).trim();
  const res = await fetch(`${baseUrl}/api/version`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { api_contract_version: expected });
});
