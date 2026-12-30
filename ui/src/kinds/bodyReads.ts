// Which fields of a body are read. The host sends a list only the fields that it names (`listReads`), and one that is read and not named looks like one that the object does not have. So the tests (`listRecords.testing.tsx`) and a
// development build (`rows.ts`) read through a body that notes what is asked of it, whether the object has it or not.

/** What was asked of a body, as pointers: the members that were read, and the maps and lists whose names were. */
export type Asked = { readonly members: Set<string>; readonly names: Set<string> };

export const nothingAsked = (): Asked => ({ members: new Set(), names: new Set() });

/** One step of a pointer. */
export const step = (name: string): string => name.replaceAll('~', '~0').replaceAll('/', '~1');

/** A value that says what `value` says and notes in `asked` what is read of it. It stands for a frozen one too: a proxy may not say another value of a member that its own target cannot change, so its target is a new one. */
export function watched(value: unknown, asked: Asked, at = ''): unknown {
  if (typeof value !== 'object' || value === null) {
    return value;
  }

  const list = Array.isArray(value);
  const pointerOf = (name: string | symbol): string | undefined =>
    typeof name !== 'string' || (list ? !/^\d+$/.test(name) : name in Object.prototype) ? undefined : `${at}/${list ? '*' : step(name)}`;
  const note = (name: string | symbol) => {
    const pointer = pointerOf(name);
    if (pointer !== undefined) {
      asked.members.add(pointer);
    }
  };
  const read = (name: string | symbol) => watched(Reflect.get(value, name), asked, pointerOf(name) ?? at);
  return new Proxy<object>(list ? Array.from({ length: value.length }) : {}, {
    get: (_, name) => {
      note(name);
      return read(name);
    },
    has: (_, name) => {
      note(name);
      return Reflect.has(value, name);
    },
    getOwnPropertyDescriptor: (target, name) => {
      note(name);
      if (list && name === 'length') {
        return Reflect.getOwnPropertyDescriptor(target, name);
      }

      return Object.hasOwn(value, name) ? { configurable: true, enumerable: true, writable: true, value: read(name) } : undefined;
    },
    ownKeys: () => {
      asked.names.add(at);
      return Reflect.ownKeys(value);
    },
  });
}

const within = (pointer: string, root: string) => pointer === root || pointer.startsWith(`${root}/`);

/**
 * What was asked for and `reads` does not name. A map or a list on the way to a named field is there when the object has it, so to read it is no fault. Its names are not: only those of a map that is named whole are all sent.
 */
export function unnamedReads({ members, names }: Asked, reads: readonly string[]): readonly string[] {
  return [
    ...[...members].filter((pointer) => !reads.some((root) => within(pointer, root) || within(root, pointer))),
    ...[...names].filter((pointer) => !reads.some((root) => within(pointer, root))).map((pointer) => `the names of ${pointer === '' ? 'the object' : pointer}`),
  ];
}
