import { SectionCard, TagList } from '@omniviewdev/kit';

import { selectorItems, type SelectorDetail } from '../../../kinds/detail/text';

/** What the controller of a template finds its Pods by: a key and its value for each label, and a line for each expression. Nothing for a selector that selects by nothing: a controller that has none, or an empty one. */
export function SelectorSection({ selector }: { readonly selector: SelectorDetail | undefined }) {
  const items = selectorItems(selector);
  if (items.length === 0) {
    return null;
  }

  return (
    <SectionCard title="Selector" meta={String(items.length)} pad>
      <div data-ov-prose="data">
        <TagList label="Selector" items={items} />
      </div>
    </SectionCard>
  );
}
