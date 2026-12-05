import { mount } from '@vue/test-utils';
import { afterEach, expect, it } from 'vitest';
import DeskGallery from '../src/studio/DeskGallery.vue';
import { studioGerman, studioText, studioLabel } from '../src/studio/copy.js';
import { setLocale } from '../src/lib/i18n.js';
afterEach(() => {
  setLocale('en');
  history.replaceState({}, '', '/');
});
it('removes pair comparison including old query links while keeping sorting and all filters', () => {
  history.replaceState({}, '', '/?sort=pair');
  setLocale('de');
  const view = mount(DeskGallery);
  expect(view.findAll('option[value=pair]')).toHaveLength(0);
  const sort = view.get(`[aria-label="${studioGerman['Sort images']}"]`);
  expect((sort.element as HTMLSelectElement).value).toBe('newest');
  expect(view.findAll('.desk-gallery-filters select')).toHaveLength(5);
  expect(view.get('[type=search]').attributes('placeholder')).toBe(
    studioGerman['Search prompts, seeds or keywords…']
  );
  expect(view.find('.pair-view').exists()).toBe(false);
  expect(view.find('.bi').exists()).toBe(false);
  view.unmount();
});
it('translates framework phases but preserves user-authored prompt and metadata text', () => {
  setLocale('de');
  expect(studioLabel('Generating image')).toBe(studioGerman['Generating image']);
  const title = 'My image';
  expect(studioText('Delete {title} permanently', { title })).toBe(
    studioGerman['Delete {title} permanently'].replace('{title}', title)
  );
  expect(studioLabel('My custom title')).toBe('My custom title');
  setLocale('en');
  expect(studioText('Image width')).toBe('Image width');
});
