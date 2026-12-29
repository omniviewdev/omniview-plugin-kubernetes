// How the readers of this module take a record of unknown shape apart: a field is there only when it has the type that it should have.

export type Fields = { readonly [name: string]: unknown };
export function members(value: unknown): Fields | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Fields : undefined;
}
export const textOf = (field: unknown) => typeof field === 'string' && field !== '' ? field : undefined;
/** A number of things, or none. */
export const count = (field: unknown) => amountOf(field) ?? 0;
/** A number that can be missing, which is not the same as none. */
export const amountOf = (field: unknown) => typeof field === 'number' && Number.isSafeInteger(field) && field >= 0 ? field : undefined;
export function instant(field: unknown): string | undefined {
  const at = typeof field === 'string' ? Date.parse(field) : NaN;
  return Number.isNaN(at) ? undefined : new Date(at).toISOString();
}
export function each<T>(field: unknown, read: (fields: Fields) => T | undefined): readonly T[] {
  if (!Array.isArray(field)) return [];
  return field.flatMap((item: unknown) => { const fields = members(item); return (fields && read(fields)) ?? []; });
}
export const texts = (field: unknown) => Array.isArray(field) ? field.filter((item): item is string => typeof item === 'string') : [];
/** Without its full stop, as the views take a sentence. */
export const sentence = (text: string) => text.replace(/\.$/, '');
export const oneOf = <T extends string>(field: unknown, ...words: readonly T[]) => words.find(word => word === field);
