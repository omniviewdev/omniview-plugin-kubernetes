import { SectionCard, TagList } from '@omniviewdev/kit';

import { MASK, type TagModel } from '../../../kinds/detail/metadata';

/** The labels or the annotations the Pods of a template are made with: the value of a key that can hold a credential is the mask, and never the value, which is not in the model. */
export function TagsSection({ title, tags }: { readonly title: 'Labels' | 'Annotations'; readonly tags: readonly TagModel[] }) {
  if (tags.length === 0) {
    return null;
  }

  return (
    <SectionCard title={title} meta={String(tags.length)} pad>
      <div data-ov-prose="data">
        <TagList label={title} items={tags.map((tag) => ({ key: tag.key, value: tag.protected ? MASK : tag.value }))} />
      </div>
    </SectionCard>
  );
}
