/**
 * A ZIP file, streamed one entry at a time. Entries are stored, not compressed: source code is
 * small and images already are.
 */
import { crc32 } from "node:zlib";

export type ZipEntry = { path: string; bytes: () => Promise<Uint8Array> };

const enc = new TextEncoder();
/** 1 January 1980, the first date ZIP can hold: the same project gives the same file. */
const DATE = 0x0021;
/** Names are UTF-8. */
const FLAGS = 0x0800;

function record(size: number, fields: [at: number, length: 2 | 4, value: number][]): Uint8Array {
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  for (const [at, length, value] of fields)
    if (length === 2) view.setUint16(at, value, true);
    else view.setUint32(at, value, true);
  return out;
}

async function* chunks(entries: Iterable<ZipEntry>): AsyncGenerator<Uint8Array> {
  const directory: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = enc.encode(entry.path);
    const body = await entry.bytes();
    const crc = crc32(body);
    const shared = (at: number): [number, 2 | 4, number][] => [
      [at, 2, 20],
      [at + 2, 2, FLAGS],
      [at + 8, 2, DATE],
      [at + 10, 4, crc],
      [at + 14, 4, body.length],
      [at + 18, 4, body.length],
      [at + 22, 2, name.length],
    ];
    yield record(30, [[0, 4, 0x04034b50], ...shared(4)]);
    yield name;
    yield body;
    directory.push(
      record(46, [[0, 4, 0x02014b50], [4, 2, 20], ...shared(6), [42, 4, offset]]),
      name,
    );
    offset += 30 + name.length + body.length;
    if (offset > 0xffffffff) throw new Error("The project is too large for a ZIP file");
  }
  yield* directory;
  yield record(22, [
    [0, 4, 0x06054b50],
    [8, 2, directory.length / 2],
    [10, 2, directory.length / 2],
    [12, 4, directory.reduce((n, d) => n + d.length, 0)],
    [16, 4, offset],
  ]);
}

export function zip(entries: Iterable<ZipEntry>): ReadableStream<Uint8Array> {
  const source = chunks(entries);
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await source.next();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    async cancel() {
      await source.return(undefined);
    },
  });
}
