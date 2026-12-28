import { useUnsaved } from '@omniviewdev/runtime/ui/v2';
import { Button, Checkbox, Chip, Disclosure, Field, FormActions, ListRows, Notice, SecretInput, SectionCard, Sheet, Stack, Status, Text, TextInput, type FormAction } from '@omniviewdev/kit';
import { useEffect, useRef, useState, type RefObject } from 'react';

import styles from '../views/views.module.css';
import { face, plural, statusProps } from '../views/words';

import type { Fault } from './ask';
import { causeFace, causeWord, kindWord, seen, wantsLogin, type Found, type Source, type Suggestion } from './facts';

// The forms of the sources. A password is in no state of a form: the field gives it to a holder, the call takes it from there, and the holder is emptied.

const said = (fault: Fault | undefined, field: string) => fault?.field === field ? { kind: 'error', text: fault.text } as const : undefined;
/** What a field has no place for. */
const Elsewhere = ({ fault, fields }: { readonly fault: Fault | undefined; readonly fields: readonly string[] }) => fault && !fields.includes(fault.field ?? '') ? <Notice tone="error" live="alert" title={fault.text} /> : null;

export type Options = { readonly caFile?: string; readonly certFile?: string; readonly keyFile?: string; readonly insecure?: boolean; readonly plainHttp?: boolean; readonly allHosts?: boolean };
type OptionsProps = { readonly options: Options; readonly set: (next: Options) => void; readonly fault: Fault | undefined; /** What is stored already. */ readonly stored?: Source['tls'] | undefined; readonly registry: boolean; readonly repository?: boolean };
type FileId = 'caFile' | 'certFile' | 'keyFile';

function FileField({ id, label, held, options, set, fault }: Pick<OptionsProps, 'options' | 'set' | 'fault'> & { readonly id: FileId; readonly label: string; readonly held: boolean }) {
  const value = options[id];
  return <Field label={label} layout="stacked" message={said(fault, id)}>
    {held && value === undefined ? <Stack direction="row" gap={8} align="center"><Status role="stopped">Set</Status><Button size="compact" onClick={() => { set({ ...options, [id]: '' }); }}>Replace</Button></Stack>
      : <TextInput width="fill" mono placeholder="/path/to/file.pem" value={value ?? ''} onValueChange={next => { set({ ...options, [id]: next }); }} />}
  </Field>;
}
/** How a server is reached. */
function Connection({ options, set, fault, stored, registry, repository }: OptionsProps) {
  const at = ['caFile', 'certFile', 'keyFile', 'plainHttp'].includes(fault?.field ?? ''), [open, setOpen] = useState(false);
  const used = Object.values({ ...stored, ...options }).filter(Boolean).length;
  return <Disclosure title="Connection" meta={used ? `${used} set` : undefined} open={open || at} onOpenChange={setOpen}><Stack gap={12}>
    <FileField id="caFile" label="Certificate authority" held={stored?.ca === true} options={options} set={set} fault={fault} />
    <FileField id="certFile" label="Client certificate" held={stored?.clientCertificate === true} options={options} set={set} fault={fault} />
    <FileField id="keyFile" label="Client key" held={stored?.clientCertificate === true} options={options} set={set} fault={fault} />
    <Stack direction="row" align="center" gap={8}><Checkbox label="Skip certificate verification" checked={options.insecure ?? stored?.insecure ?? false} onCheckedChange={insecure => { set({ ...options, insecure }); }} />
      {(options.insecure ?? stored?.insecure) && <Chip size="small" tone="warning" icon="shield-off">Not verified</Chip>}</Stack>
    {registry && <Checkbox label="Plain HTTP" checked={options.plainHttp ?? stored?.plainHttp ?? false} onCheckedChange={plainHttp => { set({ ...options, plainHttp }); }} />}
    {repository && stored?.allHosts && <Checkbox label="Send login to all hosts" checked={options.allHosts ?? true} onCheckedChange={allHosts => { set({ ...options, allHosts }); }} />}
  </Stack></Disclosure>;
}

type Typed = { readonly holder: RefObject<string>; readonly has: boolean; readonly type: (value: string) => void; readonly forget: () => void };
/** What is typed into a password field, for as long as the form is there. */
function useTyped(): Typed {
  const holder = useRef(''), [has, setHas] = useState(false);
  useEffect(() => () => { holder.current = ''; }, []);
  return { holder, has, type: value => { holder.current = value; setHas(value !== ''); }, forget: () => { holder.current = ''; setHas(false); } };
}
/** One question to a server, for what is typed at the moment. Anything else that is typed gives it up, and its answer is dropped. */
function useAsking() {
  const going = useRef<AbortController>(undefined), [host, tell] = useState<string>();
  useEffect(() => () => { going.current?.abort(); }, []);
  const stop = () => { going.current?.abort(); going.current = undefined; tell(undefined); };
  /** Answers undefined when the question was given up, or another one is on its way. */
  async function ask<T>(of: string, question: (signal: AbortSignal) => Promise<T>): Promise<{ readonly answer: T } | undefined> {
    if (going.current) return undefined;
    const controller = new AbortController();
    going.current = controller;
    tell(of);
    const answer = await question(controller.signal);
    if (controller.signal.aborted) return undefined;
    stop();
    return { answer };
  }
  return { ask, stop, asks: host !== undefined, line: host !== undefined && <Stack direction="row" align="center" gap={8}><Status role="progress">{`Asking ${host}`}</Status><Button size="compact" icon="square" onClick={stop}>Stop</Button></Stack> };
}
const hostOf = (address: string) => /^(?:[a-z]+:\/\/)?(?:[^/@]*@)?([^/]+)/i.exec(address.trim())?.[1] ?? 'server';
type LoginProps = { readonly user: string; readonly setUser: (user: string) => void; readonly typed: Typed; readonly fault: Fault | undefined; readonly store: string; readonly plain: boolean };
/** Enter sends nothing here: a login goes out by the button of its form alone. */
const LoginFields = ({ user, setUser, typed, fault, store, plain }: LoginProps) => <Stack gap={12}>
  <Field label="User name" layout="stacked" message={said(fault, 'username')}><TextInput width="fill" value={user} onValueChange={setUser} /></Field>
  <Field label="Password or token" layout="stacked" message={said(fault, 'password')}><SecretInput width="fill" presence="unset" changed={typed.has} onValueChange={typed.type} onRevert={typed.forget} /></Field>
  {store && <Chip size="small" tone={plain ? 'warning' : 'neutral'} icon={plain ? 'file-text' : 'key-round'} tip={store}>{plain ? 'Stored in plain text' : store}</Chip>}
</Stack>;

const Result = ({ found }: { readonly found: Found }) => {
  const shown = found.cause ? causeFace(found.cause) : face('healthy', 'Found');
  return <SectionCard title={kindWord(found.kind)} level={3} pad><Stack gap={8}>
    <Stack direction="row" gap={12} align="center"><Status {...statusProps(shown)}>{shown.label}</Status>{found.charts !== undefined && <Text>{[plural(found.charts, 'chart'), found.charts === 1 && found.chart].filter(Boolean).join(': ')}</Text>}</Stack>
    <span className={styles.code}>{found.clear}</span>
    {found.at && <span className={styles.code}>{found.at}</span>}
    <div className={styles.group}>
      {found.version && <Chip size="small">All versions</Chip>}
      {found.open && <Chip size="small">No login needed</Chip>}
      {found.unsure && <Chip size="small" icon="key-round">May need a login</Chip>}
      {found.plainHttp && <Chip size="small" tone="warning" icon="shield-alert">No encryption</Chip>}
      {found.imitates && <Chip size="small" tone="warning" icon="copy">{`Not the known ${found.imitates}`}</Chip>}
    </div>
  </Stack></SectionCard>;
};

/** What a person typed, as it is asked about. */
export type Draft = { readonly address: string; readonly name: string; readonly options: Options; readonly username: string };
type AddProps = {
  readonly suggestions: readonly Suggestion[]; readonly close: () => void; readonly open: (id: string) => void;
  /** Looks what is at the address. The password goes along once. */
  readonly look: (draft: Draft, password: string, signal: AbortSignal) => Promise<{ readonly found?: Found | undefined; readonly fault?: Fault | undefined }>;
  /** Stores the source, and then its login if one was tried. It answers what is wrong, or nothing once the form is no longer needed. */
  readonly add: (draft: Draft, found: Found) => Promise<Fault | undefined>;
};
/** A new source: its address says what it is, and the server is asked before anything is stored. */
export function AddSource({ suggestions, close, open, look, add }: AddProps) {
  const [address, setAddress] = useState(''), [name, setName] = useState<string>(), [options, setOptions] = useState<Options>({}), [user, setUser] = useState('');
  const typed = useTyped(), [found, find] = useState<Found>(), [fault, blame] = useState<Fault>(), [busy, setBusy] = useState(false), [asked, setAsked] = useState(false), { ask, stop, asks, line } = useAsking();
  // Where a login for this address goes. It stands beside the fields while the login is typed.
  const [place, keep] = useState<Pick<Found, 'store' | 'storePlain'>>(), turn = useRef(0);
  // What was found holds for exactly what was asked. Another address, another option or another login is another question.
  const changed = () => { turn.current += 1; stop(); find(undefined); blame(undefined); };
  // A login was typed for one server. It goes to no other.
  const lead = (next: string) => { setAddress(next); setAsked(false); setUser(''); keep(undefined); typed.forget(); changed(); };
  const draft = { address, name: name ?? found?.name ?? '', options, username: user };
  async function check(at = address) {
    if (busy || !at.trim()) return;
    blame(undefined);
    const came = await ask(hostOf(at), signal => look({ ...draft, address: at, name: name ?? '' }, typed.holder.current, signal));
    if (!came) return;
    const { found: next, fault: wrong } = came.answer;
    find(next); blame(wrong);
    if (next) keep(next);
    if (next && wantsLogin(next.cause)) { setAsked(true); if (next.cause === 'refused') blame({ text: causeWord('refused'), field: 'password' }); }
    if (next?.cause === '') { typed.forget(); setAsked(next.unsure); }
  }
  async function store() {
    if (busy || !found) return;
    const of = turn.current;
    setBusy(true); blame(undefined);
    const wrong = await add(draft, found);
    setBusy(false);
    if (turn.current === of) blame(wrong);
  }
  const exists = found?.exists, good = found?.cause === '', named = draft.name.trim() ? undefined : 'Enter a name';
  // Nothing is lost with the address of a source that is there already.
  useUnsaved('Add source', !exists && !busy && (address.trim() !== '' || user !== '' || typed.has));
  const again: FormAction = { label: 'Check', icon: 'search', busy: busy || asks, disabledReason: address.trim() ? undefined : 'Enter an address', onSelect: () => { void check(); } };
  const primary: FormAction = exists ? { label: 'Open source', onSelect: () => { open(exists); } } : good ? { label: 'Add source', icon: 'plus', busy, disabledReason: named, onSelect: () => { void store(); } } : again;
  return <Sheet data-ov-form="address" title="Add source" icon="plus" onClose={close} footer={<FormActions cancel={{ label: 'Cancel', onSelect: close }} primary={primary}
    secondary={found && !good && !exists ? [{ label: 'Add anyway', busy, disabledReason: named, onSelect: () => { void store(); } }] : undefined} />}>
    <Stack gap={16}>
      <Field label="Address" layout="stacked" message={said(fault, 'address') ?? (exists ? { kind: 'warning', text: 'Already added' } : undefined)}>
        <TextInput width="fill" mono placeholder="https:// or oci://" value={address} onValueChange={lead} onCommit={() => { void check(); }} /></Field>
      {(asked || user !== '') && !exists && (!good || found.unsure) && <LoginFields user={user} setUser={next => { setUser(next); changed(); }} typed={{ ...typed, type: value => { typed.type(value); changed(); } }} fault={fault} store={place?.store ?? ''} plain={place?.storePlain ?? false} />}
      {line}
      {found && <Result found={found} />}
      {found && !exists && <Field label="Name" layout="stacked" message={said(fault, 'name')}><TextInput width="fill" maxLength={63} value={draft.name} onValueChange={next => { setName(next); blame(undefined); }} /></Field>}
      <Elsewhere fault={fault} fields={['address', ...(found ? ['name'] : []), 'username', 'password', 'caFile', 'certFile', 'keyFile', 'plainHttp']} />
      {!address && suggestions.length > 0 ? <SectionCard title="Well-known" level={3}><ListRows label="Well-known repositories" rows={suggestions.map(item => ({ id: item.name, title: item.name, detail: item.about, onActivate: () => { lead(item.address); void check(item.address); } }))} /></SectionCard>
        : <Connection options={options} set={next => { setOptions(next); changed(); }} fault={fault} registry={!address.trim().toLowerCase().startsWith('http')} />}
    </Stack>
  </Sheet>;
}

type EditProps = { readonly source: Source; readonly close: () => void; readonly save: (next: { readonly name?: string; readonly address?: string } & Options) => Promise<Fault | undefined> };
export function EditSource({ source, close, save }: EditProps) {
  const [name, setName] = useState(source.name), [address, setAddress] = useState(seen(source)), [options, setOptions] = useState<Options>({}), [fault, blame] = useState<Fault>(), [busy, setBusy] = useState(false);
  const next = { ...(name === source.name ? {} : { name }), ...(address === seen(source) ? {} : { address }), ...options };
  useUnsaved(`Edit ${source.name}`, !busy && Object.keys(next).length > 0);
  async function store() {
    if (busy || !Object.keys(next).length) return;
    setBusy(true);
    const wrong = await save(next);
    setBusy(false); blame(wrong);
  }
  return <Sheet data-ov-form="edit" title={`Edit ${source.name}`} icon="pencil" meta={kindWord(source.kind)} onClose={close} footer={<FormActions cancel={{ label: 'Cancel', onSelect: close }}
    primary={{ label: 'Save', busy, disabledReason: Object.keys(next).length ? undefined : 'Nothing changed', onSelect: () => { void store(); } }} />}>
    <Stack gap={16}>
      <Field label="Name" layout="stacked" message={said(fault, 'name')}><TextInput width="fill" maxLength={63} value={name} onValueChange={next => { setName(next); blame(undefined); }} /></Field>
      <Field label="Address" layout="stacked" message={said(fault, 'address')}><TextInput width="fill" mono value={address} onValueChange={next => { setAddress(next); blame(undefined); }} /></Field>
      <Elsewhere fault={fault} fields={['name', 'address', 'caFile', 'certFile', 'keyFile']} />
      <Connection options={options} set={next => { setOptions(next); blame(undefined); }} fault={fault} stored={source.tls} registry={source.kind === 'registry'} repository={source.kind === 'repository'} />
    </Stack>
  </Sheet>;
}

type SignProps = { readonly source: Source; readonly close: () => void; /** Tries the login, and has the host ask before it is stored. */ readonly sign: (username: string, password: string, signal: AbortSignal) => Promise<Fault | undefined> };
export function SignIn({ source, close, sign }: SignProps) {
  const [user, setUser] = useState(''), typed = useTyped(), [fault, blame] = useState<Fault>(), { ask, stop, asks, line } = useAsking();
  const { login } = source, lacks = user ? typed.has ? undefined : 'Enter a password' : 'Enter a user name', changed = () => { stop(); blame(undefined); };
  useUnsaved(`Log in to ${source.name}`, !asks && (user !== '' || typed.has));
  async function send() {
    if (lacks) return;
    blame(undefined);
    const came = await ask(source.host, signal => sign(user, typed.holder.current, signal));
    if (came) blame(came.answer);
  }
  return <Sheet data-ov-form="login" size="narrow" title={`Log in to ${source.name}`} icon="key-round" meta={source.host} onClose={close} footer={<FormActions cancel={{ label: 'Cancel', onSelect: close }} primary={{ label: 'Log in', busy: asks, disabledReason: lacks, onSelect: () => { void send(); } }} />}>
    <Stack gap={16}>
      <LoginFields user={user} setUser={next => { setUser(next); changed(); }} typed={{ ...typed, type: value => { typed.type(value); changed(); } }} fault={fault} store={login.store} plain={login.storePlain} />
      {line}
      <Elsewhere fault={fault} fields={['username', 'password']} />
      {login.shared > 0 && <Text tone="muted">{`Shared with ${plural(login.shared, 'source')}`}</Text>}
    </Stack>
  </Sheet>;
}
