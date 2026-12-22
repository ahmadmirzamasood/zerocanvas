/**
 * Just enough tar to send a project into the build sandbox and read the site back, streaming
 * both ways so a large site never sits in memory. Writes POSIX headers (pax records for long or
 * non-ASCII paths); reads regular files and ignores everything else.
 */
const BLOCK = 512;
const enc = new TextEncoder();
const dec = new TextDecoder();

export type TarSource = {
  path: string;
  size: number;
  body: Uint8Array | (() => Promise<ReadableStream<Uint8Array>>);
};

export type TarEntry = { path: string; size: number; body: ReadableStream<Uint8Array> };

export const textFile = (path: string, text: string): TarSource => {
  const body = enc.encode(text);
  return { path, size: body.length, body };
};

function header(name: Uint8Array, size: number, type: "0" | "x"): Uint8Array {
  const h = new Uint8Array(BLOCK);
  const text = (at: number, s: string) => h.set(enc.encode(s), at);
  const octal = (at: number, length: number, n: number) =>
    text(at, n.toString(8).padStart(length - 1, "0"));
  h.set(name.subarray(0, 100), 0);
  octal(100, 8, 0o644);
  octal(108, 8, 0);
  octal(116, 8, 0);
  octal(124, 12, size);
  octal(136, 12, 0);
  text(148, "        ");
  text(156, type);
  text(257, "ustar");
  text(263, "00");
  const sum = h.reduce((a, b) => a + b, 0);
  text(148, `${sum.toString(8).padStart(6, "0")}\0 `);
  return h;
}

const padding = (size: number) => new Uint8Array((BLOCK - (size % BLOCK)) % BLOCK);

/** `<length> path=<value>\n`, where length counts itself. */
function paxPath(path: string): Uint8Array {
  const rest = enc.encode(` path=${path}\n`).length;
  let length = rest + String(rest).length;
  if (String(length).length !== String(rest).length) length = rest + String(length).length;
  return enc.encode(`${length} path=${path}\n`);
}

async function* chunks(files: Iterable<TarSource>): AsyncGenerator<Uint8Array> {
  for (const file of files) {
    const name = enc.encode(file.path);
    if (name.length > 100 || name.length !== file.path.length) {
      const record = paxPath(file.path);
      yield header(enc.encode("pax"), record.length, "x");
      yield record;
      yield padding(record.length);
    }
    yield header(name, file.size, "0");
    let sent = 0;
    if (file.body instanceof Uint8Array) {
      sent = file.body.length;
      yield file.body;
    } else {
      const reader = (await file.body()).getReader();
      for (let r = await reader.read(); !r.done; r = await reader.read()) {
        sent += r.value.length;
        yield r.value;
      }
    }
    if (sent !== file.size) throw new Error(`${file.path} changed size while it was being read`);
    yield padding(file.size);
  }
  yield new Uint8Array(BLOCK * 2);
}

/** A byte stream, which is the only kind a Durable Object call can carry. */
export function writeTar(files: Iterable<TarSource>): ReadableStream<Uint8Array> {
  const source = chunks(files);
  return new ReadableStream({
    type: "bytes",
    async pull(controller) {
      for (;;) {
        const { done, value } = await source.next();
        if (done) {
          controller.close();
          controller.byobRequest?.respond(0);
          return;
        }
        if (value.length) {
          controller.enqueue(value.slice());
          return;
        }
      }
    },
    async cancel() {
      await source.return(undefined);
    },
  });
}

/**
 * Regular files in the archive, in order. Read each entry's `body` before asking for the next;
 * whatever is left of it is skipped. Throws if the archive ends early.
 */
export async function* readTar(stream: ReadableStream<Uint8Array>): AsyncGenerator<TarEntry> {
  const reader = stream.getReader();
  let held: Uint8Array = new Uint8Array(0);
  /** Up to `max` bytes; null at the end of the stream. */
  const some = async (max: number): Promise<Uint8Array | null> => {
    while (!held.length) {
      const { done, value } = await reader.read();
      if (done) return null;
      held = value;
    }
    const part = held.subarray(0, max);
    held = held.subarray(part.length);
    return part;
  };
  const exactly = async (n: number): Promise<Uint8Array> => {
    const out = new Uint8Array(n);
    for (let at = 0; at < n; ) {
      const part = await some(n - at);
      if (!part) throw new Error("The archive ended early");
      out.set(part, at);
      at += part.length;
    }
    return out;
  };
  const text = (h: Uint8Array, at: number, length: number) =>
    dec.decode(h.subarray(at, at + length)).split("\0")[0] ?? "";

  let longPath: string | null = null;
  try {
    for (;;) {
      const h = await exactly(BLOCK);
      if (h.every((b) => b === 0)) return;
      const size = Number.parseInt(text(h, 124, 12).trim() || "0", 8);
      if (!Number.isSafeInteger(size) || size < 0) throw new Error("Unreadable archive");
      const type = text(h, 156, 1) || "0";
      if (type === "x") {
        const records = dec.decode(await exactly(size));
        longPath = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(records)?.[1] ?? longPath;
        await exactly(padding(size).length);
        continue;
      }
      const prefix = text(h, 345, 155);
      const path = longPath ?? (prefix ? `${prefix}/` : "") + text(h, 0, 100);
      longPath = null;
      let left = size;
      if (type === "0") {
        yield {
          path: path.replace(/^\.\//, ""),
          size,
          // No read-ahead: an unread body must not take bytes while the rest is being skipped.
          body: new ReadableStream<Uint8Array>(
            {
              async pull(controller) {
                const part = left ? await some(left) : null;
                if (part) {
                  left -= part.length;
                  controller.enqueue(part);
                } else if (left) {
                  return controller.error(new Error("The archive ended early"));
                }
                if (!left) controller.close();
              },
            },
            { highWaterMark: 0 },
          ),
        };
      }
      while (left) {
        const part = await some(left);
        if (!part) throw new Error("The archive ended early");
        left -= part.length;
      }
      await exactly(padding(size).length);
    }
  } finally {
    reader.releaseLock();
  }
}
