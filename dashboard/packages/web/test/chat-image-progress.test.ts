import { mount } from '@vue/test-utils';
import { expect, it } from 'vitest';
import ChatImageProgress from '../src/components/ChatImageProgress.vue';

it('shows actual sampler progress and the approximate remaining time separately', async () => {
  const progress = { id: 'a'.repeat(32), status: 'running' as const };
  const wrapper = mount(ChatImageProgress, {
    props: { progress: { ...progress, phase: 'Encoding prompt', remainingSeconds: 130 } },
  });
  expect(wrapper.text()).toContain('Encoding the prompt');
  expect(wrapper.text()).toContain('About 2 min 10 s left');
  expect(wrapper.get('progress').attributes('value')).toBeUndefined();
  await wrapper.setProps({
    progress: { ...progress, phase: 'Generating image', step: 2, steps: 6 },
  });
  expect(wrapper.get('progress').attributes('value')).toBe('2');
  expect(wrapper.get('progress').attributes('max')).toBe('6');
  expect(wrapper.text()).toContain('XE Imagen step 2/6 · 33%');
  await wrapper.setProps({
    progress: {
      ...progress,
      status: 'generated',
      phase: 'Restoring text engine',
      remainingSeconds: 50,
    },
  });
  expect(wrapper.text()).toContain('Switching GPU back to the text engine');
  expect(wrapper.text()).toContain('About 50 s left');
  expect(wrapper.get('progress').attributes('value')).toBeUndefined();
});
