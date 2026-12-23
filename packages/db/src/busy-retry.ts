import type { D1Binding } from "./client.ts";

/**
 * Retries a database call that failed because another process was writing (P11-18).
 *
 * Locally the web app and each worker run as separate processes that share one SQLite file, and
 * a write fails at once with SQLITE_BUSY while another process is writing. A deployed D1 database
 * has a single writer, so this shouldn't come up there. SQLite applies nothing when it reports
 * SQLITE_BUSY (a batch is rolled back), so running the same call again can't apply it twice.
 */
const MAX_ATTEMPTS = 10;
const MAX_DELAY_MS = 200;

const isBusy = (error: unknown) => String(error).includes("SQLITE_BUSY");

async function retryBusy<T>(call: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await call();
    } catch (error) {
      if (attempt >= MAX_ATTEMPTS || !isBusy(error)) throw error;
      // Random, so two processes don't keep colliding.
      const delay = Math.random() * Math.min(MAX_DELAY_MS, 10 * 2 ** attempt);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

type Method = (...args: unknown[]) => unknown;

/** `target` with some methods replaced; the rest run on the original object. */
function override<T extends object>(target: T, methods: Record<string, Method>): T {
  return new Proxy(target, {
    get(object, key) {
      if (typeof key === "string" && Object.hasOwn(methods, key)) return methods[key];
      const value: unknown = Reflect.get(object, key, object);
      return typeof value === "function" ? value.bind(object) : value;
    },
  });
}

/** The same D1 binding, with every statement and batch retried while the database is locked. */
export function withBusyRetry(d1: D1Binding): D1Binding {
  type Statement = ReturnType<D1Binding["prepare"]>;
  // `batch` only accepts the binding's own statements, so remember what each wrapper stands for.
  const originals = new WeakMap<object, Statement>();
  const wrap = (statement: Statement): Statement => {
    const retried =
      (name: "first" | "run" | "all" | "raw"): Method =>
      (...args) =>
        retryBusy(async () => (statement[name] as Method).apply(statement, args));
    const wrapped = override(statement, {
      bind: (...values) => wrap(statement.bind(...values)),
      first: retried("first"),
      run: retried("run"),
      all: retried("all"),
      raw: retried("raw"),
    });
    originals.set(wrapped, statement);
    return wrapped;
  };
  return override(d1, {
    prepare: (query) => wrap(d1.prepare(query as string)),
    batch: (statements) => {
      const own = (statements as Statement[]).map((s) => originals.get(s) ?? s);
      return retryBusy(async () => (d1.batch as Method).call(d1, own));
    },
  });
}
