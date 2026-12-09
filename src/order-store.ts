import { readFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Pool, PoolConfig } from "pg";

// A snapshot of the drink at order time; it may differ from the current menu.
export type OrderedDrink = {
  id: string;
  name: string;
  description: string;
  price: number;
};

export type CoffeeOrder = {
  id: number;
  item: OrderedDrink;
  message: string;
};

export type NewOrder = Omit<CoffeeOrder, "id">;

export interface OrderStore {
  init(): Promise<void>;
  // Can this replica save orders right now? Checked by the readiness probe, so a replica
  // that can't reach its database gets no traffic.
  ready(): Promise<boolean>;
  // Gives the order the next id, saves it and returns it.
  add(order: NewOrder): Promise<CoffeeOrder>;
}

// DB_CONFIG_DIR or DATABASE_URL set -> Postgres (shared by every replica, so the API can run
// more than one). Otherwise -> a JSON file (local development and tests; one replica only).
export function createOrderStore(env = process.env): OrderStore {
  if (env.DB_CONFIG_DIR) {
    return new PostgresOrderStore(
      watched(new Pool(poolConfigFromDir(env.DB_CONFIG_DIR))),
    );
  }
  if (env.DATABASE_URL) {
    return new PostgresOrderStore(
      watched(
        new Pool({ connectionString: env.DATABASE_URL, ...POOL_DEFAULTS }),
      ),
    );
  }
  return new FileOrderStore(
    env.ORDERS_FILE ?? join(process.cwd(), "data", "orders.json"),
  );
}

// ---------------------------------------------------------------- Postgres

const POOL_DEFAULTS = {
  max: 5,
  connectionTimeoutMillis: 3_000,
  idleTimeoutMillis: 30_000,
} satisfies PoolConfig;

// Connection settings from a mounted Kubernetes Secret, one file per key:
// host, port, database, user, password and, for TLS, ca.pem. Files are read when a new
// connection opens, so a changed password needs no restart.
export function poolConfigFromDir(dir: string): PoolConfig {
  const read = (name: string) => readFileSyncTrim(join(dir, name));
  const ca = readOptional(join(dir, "ca.pem"));
  return {
    host: read("host"),
    port: Number(readOptional(join(dir, "port")) ?? "5432"),
    database: read("database"),
    user: read("user"),
    password: async () =>
      (await readFile(join(dir, "password"), "utf8")).trim(),
    // RDS: verified TLS with the AWS CA bundle. In-cluster Postgres (no ca.pem): plain.
    ssl: ca ? { ca, rejectUnauthorized: true } : undefined,
    ...POOL_DEFAULTS,
  };
}

// When the database restarts or fails over, it drops idle pooled connections and the pool
// emits "error". Unhandled, that event would crash the whole API (menu included); handled,
// the pool just opens new connections when the database is back.
function watched(pool: Pool): Pool {
  pool.on("error", (error) => {
    console.warn(`Postgres connection lost: ${error.message}`);
  });
  return pool;
}

type Queryable = Pick<Pool, "query">;

export class PostgresOrderStore implements OrderStore {
  private schema?: Promise<void>;

  constructor(private readonly pool: Queryable) {}

  // Nothing blocks startup: the table is created on first use, so the API starts (and
  // answers liveness) even while the database is still coming up.
  async init() {}

  async ready() {
    try {
      await this.ensureSchema();
      await this.pool.query("SELECT 1");
      return true;
    } catch {
      return false;
    }
  }

  async add(order: NewOrder): Promise<CoffeeOrder> {
    await this.ensureSchema();
    // The sequence behind "id" never hands out the same number twice, on any replica.
    const { rows } = await this.pool.query<{ id: string }>(
      "INSERT INTO orders (item, message) VALUES ($1, $2) RETURNING id",
      [JSON.stringify(order.item), order.message],
    );
    return { id: Number(rows[0].id), ...order };
  }

  private ensureSchema(): Promise<void> {
    this.schema ??= this.pool
      .query(
        `CREATE TABLE IF NOT EXISTS orders (
           id         bigserial PRIMARY KEY,
           item       jsonb NOT NULL,
           message    text NOT NULL,
           created_at timestamptz NOT NULL DEFAULT now()
         )`,
      )
      .then(
        () => undefined,
        (error: unknown) => {
          this.schema = undefined; // try again next time
          throw error;
        },
      );
    return this.schema;
  }
}

function readFileSyncTrim(file: string): string {
  const value = readOptional(file);
  if (!value) throw new Error(`Missing database setting: ${file}`);
  return value;
}

function readOptional(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------- JSON file

export class FileOrderStore implements OrderStore {
  private orders: CoffeeOrder[] = [];
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(private readonly ordersFile: string) {}

  async init() {
    try {
      this.orders = await this.load();
    } catch (error) {
      if (!isNodeError(error) || error.code !== "ENOENT") {
        throw error;
      }

      await mkdir(dirname(this.ordersFile), { recursive: true });
      await writeFile(this.ordersFile, "[]\n", { flag: "wx" }).catch(
        async (writeError: unknown) => {
          if (!isNodeError(writeError) || writeError.code !== "EEXIST") {
            throw writeError;
          }
          this.orders = await this.load();
        },
      );
    }
  }

  async ready() {
    return true; // init() already loaded the file
  }

  add(order: NewOrder): Promise<CoffeeOrder> {
    const saveOrder = async () => {
      const saved: CoffeeOrder = {
        id: Math.max(0, ...this.orders.map(({ id }) => id)) + 1,
        ...order,
      };
      const nextOrders = [...this.orders, saved];
      const temporaryFile = `${this.ordersFile}.${process.pid}.tmp`;

      await mkdir(dirname(this.ordersFile), { recursive: true });
      await writeFile(
        temporaryFile,
        `${JSON.stringify(nextOrders, null, 2)}\n`,
      );
      await rename(temporaryFile, this.ordersFile);
      this.orders = nextOrders;
      return saved;
    };

    const pendingOrder = this.writeQueue.then(saveOrder, saveOrder);
    this.writeQueue = pendingOrder.then(
      () => undefined,
      () => undefined,
    );
    return pendingOrder;
  }

  private async load(): Promise<CoffeeOrder[]> {
    const contents = await readFile(this.ordersFile, "utf8");
    const parsed: unknown = JSON.parse(contents);
    if (!Array.isArray(parsed) || !parsed.every(isCoffeeOrder)) {
      throw new Error(`Invalid order data in ${this.ordersFile}`);
    }
    return parsed;
  }
}

// Checks the shape of a stored order only. Saved orders are a historical record,
// so they must stay valid after the menu changes (a new price, a renamed or
// removed drink); otherwise the API would refuse to start on existing data.
function isCoffeeOrder(value: unknown): value is CoffeeOrder {
  if (!value || typeof value !== "object") return false;
  const order = value as Record<string, unknown>;
  const item = order.item as Record<string, unknown> | null | undefined;
  if (!item || typeof item !== "object") return false;

  return (
    Number.isSafeInteger(order.id) &&
    Number(order.id) > 0 &&
    typeof item.id === "string" &&
    typeof item.name === "string" &&
    typeof item.price === "number" &&
    typeof order.message === "string"
  );
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
