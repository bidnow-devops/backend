const assert = require("node:assert/strict");
const { mkdtemp, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const test = require("node:test");
const { Pool } = require("pg");
const {
  FileOrderStore,
  PostgresOrderStore,
  createOrderStore,
  poolConfigFromDir,
} = require("../dist/order-store");

const drink = {
  id: "espresso",
  name: "Espresso",
  description: "x",
  price: 2.5,
};

test("DB_CONFIG_DIR or DATABASE_URL selects Postgres, otherwise a file", async () => {
  const pg = createOrderStore({
    DATABASE_URL: "postgres://u:p@127.0.0.1:1/db",
  });
  assert.ok(pg instanceof PostgresOrderStore);
  assert.ok(
    createOrderStore({ ORDERS_FILE: "/tmp/x.json" }) instanceof FileOrderStore,
  );
});

test("reads connection settings from the mounted Secret, password on each connect", async () => {
  const dir = await mkdtemp(join(tmpdir(), "coffee-db-"));
  try {
    for (const [k, v] of Object.entries({
      host: "db.example\n",
      database: "orders",
      user: "app",
      password: "first\n",
    })) {
      await writeFile(join(dir, k), v);
    }
    const config = poolConfigFromDir(dir);
    assert.equal(config.host, "db.example");
    assert.equal(config.port, 5432);
    assert.equal(config.ssl, undefined); // no ca.pem: in-cluster Postgres
    assert.equal(await config.password(), "first");

    await writeFile(join(dir, "password"), "second");
    assert.equal(await config.password(), "second");

    await writeFile(join(dir, "ca.pem"), "CERT");
    assert.deepEqual(poolConfigFromDir(dir).ssl, {
      ca: "CERT",
      rejectUnauthorized: true,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("not ready while the database is unreachable", async () => {
  const store = new PostgresOrderStore({
    query: async () => {
      throw new Error("connection refused");
    },
  });
  assert.equal(await store.ready(), false);
});

// Against a real Postgres when TEST_DATABASE_URL is set, e.g.
//   docker run -d -p 5433:5432 -e POSTGRES_PASSWORD=test postgres:17-alpine
//   TEST_DATABASE_URL=postgres://postgres:test@127.0.0.1:5433/postgres npm test
test(
  "Postgres store: unique ids across replicas, orders survive a restart",
  { skip: !process.env.TEST_DATABASE_URL && "TEST_DATABASE_URL not set" },
  async () => {
    const url = process.env.TEST_DATABASE_URL;
    const admin = new Pool({ connectionString: url });
    await admin.query("DROP TABLE IF EXISTS orders");

    const poolA = new Pool({ connectionString: url });
    const poolB = new Pool({ connectionString: url });
    try {
      const a = new PostgresOrderStore(poolA); // two replicas, one database
      const b = new PostgresOrderStore(poolB);
      assert.equal(await a.ready(), true);

      const orders = await Promise.all([
        a.add({ item: drink, message: "1" }),
        b.add({ item: drink, message: "2" }),
        a.add({ item: drink, message: "3" }),
        b.add({ item: drink, message: "4" }),
      ]);
      const ids = orders.map((o) => o.id).sort((x, y) => x - y);
      assert.deepEqual(ids, [1, 2, 3, 4]);

      const { rows } = await admin.query(
        "SELECT item FROM orders WHERE id = 1",
      );
      assert.deepEqual(rows[0].item, drink);

      const restarted = new PostgresOrderStore(poolA);
      assert.equal((await restarted.add({ item: drink, message: "5" })).id, 5);
    } finally {
      await admin.query("DROP TABLE IF EXISTS orders");
      await Promise.all([poolA.end(), poolB.end(), admin.end()]);
    }
  },
);

// Regression: the database dropping idle connections (restart, failover) must not crash the API.
test(
  "survives the database dropping its connections",
  { skip: !process.env.TEST_DATABASE_URL && "TEST_DATABASE_URL not set" },
  async () => {
    const url = process.env.TEST_DATABASE_URL;
    const admin = new Pool({ connectionString: url });
    const store = createOrderStore({ DATABASE_URL: url });
    try {
      assert.equal(await store.ready(), true); // opens an idle pooled connection
      await admin.query(
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND datname = current_database()",
      );
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(await store.ready(), true); // reconnects
      assert.ok((await store.add({ item: drink, message: "after" })).id > 0);
    } finally {
      await admin.query("DROP TABLE IF EXISTS orders");
      await admin.end();
    }
  },
);
