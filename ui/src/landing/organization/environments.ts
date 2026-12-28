// The environments a person may say a connection is: a CLOSED vocabulary, the mock's (`k8s-organization.js`), chosen by the person in `identities.v1` and never read from a name, a label or a tag. The id is what is stored and what a rule and a search say; the label is what a page draws.
// An id this build does not know (a later build's) is kept as it was, drawn as unavailable and read as nothing: it is no fact (`rules.ts`), so no rule or search takes it for another environment. Framework-free.

export const ENVIRONMENTS = [
  { id: 'production', label: 'Production' },
  { id: 'staging', label: 'Staging' },
  { id: 'development', label: 'Development' },
  { id: 'testing', label: 'Testing' },
] as const;

export type Environment = (typeof ENVIRONMENTS)[number]['id'];

export const isEnvironment = (value: unknown): value is Environment => ENVIRONMENTS.some(({ id }) => id === value);

/** What a page says of an id that this build does not know. */
export const UNAVAILABLE = 'Unavailable environment';

/** What a page calls the environment a connection has, by its stored id: its label, `UNAVAILABLE` for an id this build does not know, and nothing where none is set. */
export const environmentWord = (id: string | undefined): string | undefined => (id === undefined ? undefined : (ENVIRONMENTS.find((environment) => environment.id === id)?.label ?? UNAVAILABLE));
