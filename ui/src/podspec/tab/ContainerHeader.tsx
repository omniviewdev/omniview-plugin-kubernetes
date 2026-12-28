import { Button, CellView, Chip, Icon, IconButton, MissingValue, ResourceGlyph, tip } from '@omniviewdev/kit';
import { useEffect, useState } from 'react';

import { stateCell } from '../../kinds/display';
import { copyText } from '../../landing/clipboard';
import type { ContainerStatusDetail } from '../../pod/data/object';
import { restartsOf } from '../../pod/overview/model';
import { commandLine, type CommandLine } from '../command';
import type { ContainerKind, ContainerState } from '../containers';
import { defaultPullPolicy, digestOf, imageReference, type ImageDigest, type ImageReference } from '../image';
import type { ContainerSpec } from '../object';

import type { PaneAction } from './actions';
import { CoveredValue } from './sections/CoveredValue';
import styles from './tab.module.css';

// What a container says of itself above its sections: its name and what it is (a sidecar, a debug container that works in another), the state it is in, whether it is ready, how often it restarted, the image it runs, the command it runs and where, and
// the buttons that act on it. A template runs nothing, so its header has the name, the image and the command, and no state and no button.

/** An argument reads no Secret, so none is refused. */
const NONE_REFUSED: ReadonlySet<string> = new Set();
const ignore = () => undefined;

/** `sha256:4f3a…9c1e` as a digest is read in a line: its algorithm and the ends of it. The whole is in the tip. */
function shortDigest(digest: string): string {
  const at = digest.indexOf(':');
  const hex = digest.slice(at + 1);
  return hex.length <= 9 ? `@${digest}` : `@${digest.slice(0, at + 1)}${hex.slice(0, 4)}\u2026${hex.slice(-4)}`;
}

/** The copy of the digest says it copied only once the clipboard took it, and for a moment only: with the glyph for the eye, and a polite live region that says Copied for a screen reader. */
function CopyDigest({ digest }: { readonly digest: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) {
      return undefined;
    }

    const timer = setTimeout(() => {
      setCopied(false);
    }, 1500);
    return () => {
      clearTimeout(timer);
    };
  }, [copied]);
  return (
    <>
      <IconButton
        icon={copied ? 'check' : 'copy'}
        label="Copy digest"
        variant="ghost"
        size="row"
        onClick={() => {
          void copyText(digest).then(setCopied);
        }}
      />
      <span role="status" className={styles.hidden} data-live="copy">
        {copied ? 'Copied' : ''}
      </span>
    </>
  );
}

function Image({ reference, pull, digest }: { readonly reference: ImageReference; readonly pull: string | undefined; readonly digest: ImageDigest | undefined }) {
  return (
    <div className={styles.image} data-ov-prose="data">
      {reference.registry === undefined ? null : <span className={styles.registry}>{reference.registry}</span>}
      <span>{reference.repository}</span>
      {reference.tag === undefined ? null : (
        <Chip size="small" mono>
          {reference.tag}
        </Chip>
      )}
      {digest === undefined ? null : (
        <>
          <span className={styles.digest} {...tip(digest.digest)}>
            {shortDigest(digest.digest)}
          </span>
          <CopyDigest digest={digest.digest} />
          {digest.pinned ? (
            <span className={styles.mark} role="img" aria-label="Pinned by digest" {...tip('Pinned by digest')}>
              <Icon name="pin" size={12} />
            </span>
          ) : null}
        </>
      )}
      {pull === undefined ? null : (
        <span className={styles.mark} role="img" aria-label={`Pull ${pull}`} {...tip(`Pull ${pull}`)}>
          <Icon name="download" size={12} />
          <span aria-hidden="true">{pull}</span>
        </span>
      )}
    </div>
  );
}

/** The command line as the kubelet reads it: the arguments in order, each of its own, a flag apart from its value. A reference to a variable the container has is a button that names it, and a reference to none is the text it was written as. */
function Command({ container, line, variables, platform, onVariable }: { readonly container: string; readonly line: CommandLine; readonly variables: ReadonlySet<string>; readonly platform: (name: string) => boolean; readonly onVariable: (name: string) => void }) {
  const keyed = line.args.map((arg, at) => ({ arg, key: String(at) }));
  return (
    <span className={styles.argv} role="group" aria-label="Command" data-ov-prose="data">
      {keyed.map(({ arg, key }, at) => (
        <span key={key}>
          {at === 0 ? null : ' '}
          <span data-arg>
            {arg.flag === undefined ? null : (
              <span className={styles.flag} data-flag>
                {arg.flag}
              </span>
            )}
            {arg.flag !== undefined && arg.parts.length > 0 ? '=' : null}
            {arg.covered === undefined ? null : (
              <CoveredValue name={arg.flag ?? `argument ${String(at + 1)}`} value={{ kind: 'masked', size: undefined, reveal: { kind: 'inline', text: arg.covered } }} container={container} readSecret={undefined} overridden={false} refused={NONE_REFUSED} onRefused={ignore} />
            )}
            {(arg.covered === undefined ? arg.parts : []).map((part, index) => {
              const partKey = `${String(index)}:${part.kind}`;
              if (part.kind === 'text') {
                return <span key={partKey}>{part.text}</span>;
              }

              if (variables.has(part.name)) {
                return (
                  <button
                    key={partKey}
                    type="button"
                    className={styles.token}
                    onClick={() => {
                      onVariable(part.name);
                    }}
                  >
                    <span aria-hidden="true">{'\u27e8'}</span>
                    {part.name}
                    <span aria-hidden="true">{'\u27e9'}</span>
                  </button>
                );
              }

              // A name the platform sets is read by the kubelet, so it is not left as written; no row is for it, so it is no button either.
              return platform(part.name) ? (
                <span key={partKey}>{`$(${part.name})`}</span>
              ) : (
                <span key={partKey} className={styles.literal} data-literal="">{`$(${part.name})`}</span>
              );
            })}
          </span>
        </span>
      ))}
    </span>
  );
}

function ActionButton({ action, icon, children }: { readonly action: PaneAction; readonly icon: 'scroll-text' | 'square-terminal' | 'wrench'; readonly children: string }) {
  return (
    <Button variant="ghost" size="row" icon={icon} disabledReason={action.disabledReason} onClick={action.onSelect}>
      {children}
    </Button>
  );
}

export type ContainerHeaderProps = {
  readonly kind: ContainerKind;
  readonly container: ContainerSpec;
  /** What the platform says of the container: absent for a template, which runs none. */
  readonly status: ContainerStatusDetail | undefined;
  readonly state: ContainerState | undefined;
  /** The key of the container's visual in the window's store. */
  readonly visual: string | undefined;
  /** The names of the variables the container runs with: a reference to one of them in its command line is a button. */
  readonly variables: ReadonlySet<string>;
  /** Whether the platform may set a variable of this name (a service's): a reference to it is neither a button nor left as written. */
  readonly platform: (name: string) => boolean;
  readonly onVariable: (name: string) => void;
  readonly logs?: PaneAction | undefined;
  readonly shell?: PaneAction | undefined;
  readonly debug?: PaneAction | undefined;
};

export function ContainerHeader({ kind, container, status, state, visual, variables, platform, onVariable, logs, shell, debug }: ContainerHeaderProps) {
  const reference = imageReference(container.image);
  const digest = digestOf(reference, status?.imageID);
  const pull = container.imagePullPolicy !== undefined && container.imagePullPolicy !== defaultPullPolicy(reference) ? container.imagePullPolicy : undefined;
  const line = commandLine(container.command, container.args);
  const ready = kind === 'regular' ? status?.ready : undefined;
  const restarts = (status?.restartCount ?? 0) > 0 ? restartsOf(status) : undefined;
  const startedAt = Date.parse(status?.state?.running?.startedAt ?? '');
  return (
    <div className={styles.header} role="group" aria-label={`${container.name} container`}>
      <div className={styles.line}>
        <div className={styles.identity}>
          <ResourceGlyph visual={visual} fallback="box" size={16} label={container.name} />
          <h2 className={styles.name} data-ov-prose="data">
            {container.name}
          </h2>
        </div>
        {kind === 'init' && container.restartPolicy === 'Always' ? (
          <Chip size="small" icon="repeat">
            Sidecar
          </Chip>
        ) : null}
        {kind === 'ephemeral' && container.targetContainerName !== undefined ? (
          <span className={styles.muted} data-ov-prose="data">
            {`\u2192 ${container.targetContainerName}`}
          </span>
        ) : null}
        {state === undefined ? null : <CellView cell={stateCell(state, 'No state')} />}
        {Number.isFinite(startedAt) && state?.word === 'Running' ? <CellView cell={{ kind: 'age', at: startedAt }} /> : null}
        {ready === undefined ? null : <span className={ready ? styles.muted : styles.warning}>{ready ? 'Ready' : 'Not ready'}</span>}
        {restarts === undefined ? null : (
          <Chip size="small" icon="rotate-cw" {...(restarts.tip === undefined ? {} : { tip: restarts.tip })}>
            {restarts.text}
          </Chip>
        )}
        {logs === undefined && shell === undefined && debug === undefined ? null : (
          <div className={styles.actions}>
            {logs === undefined ? null : (
              <ActionButton action={logs} icon="scroll-text">
                Logs
              </ActionButton>
            )}
            {shell === undefined ? null : (
              <ActionButton action={shell} icon="square-terminal">
                Shell
              </ActionButton>
            )}
            {debug === undefined ? null : (
              <ActionButton action={debug} icon="wrench">
                Debug…
              </ActionButton>
            )}
          </div>
        )}
      </div>
      {reference === undefined ? null : <Image reference={reference} pull={pull} digest={digest} />}
      <div className={styles.command}>
        {line === undefined ? (
          <MissingValue name="No command" reason="Image default" />
        ) : (
          <div className={styles.commandLine}>
            <span className={styles.prompt}>
              <Icon name="chevron-right" size={12} />
            </span>
            <Command container={container.name} line={line} variables={variables} platform={platform} onVariable={onVariable} />
          </div>
        )}
        {container.workingDir === undefined || container.workingDir === '' ? null : (
          <Chip size="small" icon="folder" mono>
            {container.workingDir}
          </Chip>
        )}
      </div>
    </div>
  );
}
