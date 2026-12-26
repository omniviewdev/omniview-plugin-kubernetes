import { Button, MiddleEllipsis, Notice, Text } from '@omniviewdev/kit';

import type { Problem } from './facts';
import styles from './kustomize.module.css';
import { verdictOf } from './says';
import { problemPlace } from './words';

/** What is wrong, with the way to it. What only this page does not render is no error. */
export const Problems = ({ problems, own, of, show, label, retry }: { readonly problems: readonly Problem[]; readonly own: string; /** Which of two kustomizations it is about. */ readonly of?: (problem: Problem) => string | undefined; readonly show: (problem: Problem) => (() => void) | undefined; /** What `show` does. */ readonly label: string; readonly retry: () => void }) => <>{problems.slice(0, 3).map((problem, at) => {
  const { code, name } = problem, { word, role, retry: canRetry } = verdictOf(code), open = show(problem);
  return <Notice key={`${at} ${code}`} tone={role === 'error' ? 'error' : 'warning'} live="status" title={[of?.(problem), word, problemPlace(problem, own)].filter(Boolean).join(' · ')}
    actions={<span className={styles.line}>{name && <span className={styles.address}><MiddleEllipsis path>{name}</MiddleEllipsis></span>}
      {open ? <Button size="compact" onClick={open}>{label}</Button> : canRetry && <Button size="compact" icon="refresh" onClick={retry}>Retry</Button>}</span>} />;
})}{problems.length > 3 && <Text tone="muted">{`+${problems.length - 3} problems`}</Text>}</>;
