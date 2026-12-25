/**
 * Looking things up by an id that came from outside (an op, a tool call, a document). Every
 * object also inherits properties such as `constructor` and `toString`, and those names are
 * valid ids, so `map[id]` can return a built-in object that all projects in the process share.
 */

/** The entry `map` itself holds under `key`, never an inherited one. */
export function own<T>(map: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

/** True for names every object has. No new thing may use one as its id. */
export function isBuiltinName(id: string): boolean {
  return id in Object.prototype;
}
