import { mount } from '@vue/test-utils';
import { afterEach, expect, it } from 'vitest';
import AppSidebar from '../src/components/AppSidebar.vue';
import { timelineToolOutput } from '../src/lib/timeline.js';
import { setLocale } from '../src/lib/i18n.js';
import type { AgentTimelineItem } from '@observatory/contracts';
afterEach(() => setLocale('en'));
it('uses actual SVG icons with accessible names for all main navigation destinations', () => {
  const wrapper = mount(AppSidebar, {
    props: {
      page: 'agent',
      collapsed: true,
      connection: 'connected',
      sync: 'none',
      loginRequired: false,
      signingOut: false,
    },
  });
  const links = wrapper.findAll('nav').at(0)!.findAll('a');
  expect(links).toHaveLength(9);
  for (const link of links) {
    expect(link.find('svg path').exists()).toBe(true);
    expect(link.attributes('aria-label')).toBeTruthy();
    expect(link.find('svg').attributes('aria-hidden')).toBe('true');
  }
  expect(wrapper.get('nav a[aria-current="page"]').attributes('href')).toBe('#/agent');
  expect(wrapper.find('.locale-switcher').exists()).toBe(false);
  wrapper.unmount();
});
it('removes browser screenshot boilerplate and preserves diagnostics and DOM reports', () => {
  const text =
    'Page reloaded.\nCurrent screenshot: 1440×900. The same image is shown in the transcript.';
  const item = {
    kind: 'tool',
    toolName: 'browser_action',
    state: 'complete',
    outputText: text,
    images: [{}],
  } as AgentTimelineItem;
  expect(timelineToolOutput(item)).toBe('');
  expect(timelineToolOutput({ ...item, state: 'error' })).toBe(text);
  expect(timelineToolOutput({ ...item, images: undefined })).toBe(text);
  expect(timelineToolOutput({ ...item, toolName: 'bash' })).toBe(text);
  expect(
    timelineToolOutput({
      ...item,
      toolName: 'browser_inspect',
      outputText:
        'DOM: Page reloaded.\nCurrent screenshot: 1440×900. The same image is shown in the transcript.',
    })
  ).toBe('DOM: Page reloaded.');
  expect(item.outputText).toBe(text);
  expect(
    timelineToolOutput({
      ...item,
      toolName: 'browser_open',
      outputText: 'Opened preview (chromium): http://127.0.0.1:3000 · Title: My page.',
    })
  ).toBe(JSON.stringify({ browser: 'chromium', url: 'http://127.0.0.1:3000', title: 'My page' }));
  expect(
    timelineToolOutput({
      ...item,
      toolName: 'browser_resize',
      outputText: 'Preview resized without reload: 820×1180.',
    })
  ).toBe('');
  expect(
    timelineToolOutput({
      ...item,
      toolName: 'browser_screenshot',
      outputText: 'Screenshot "Preview" captured. Returned image to agent.',
    })
  ).toBe('');
  expect(
    timelineToolOutput({
      ...item,
      toolName: 'browser_screenshot',
      outputText:
        'Screenshot "Preview" captured (height clipped to 8192 px). Returned image to agent.',
    })
  ).toBe('Screenshot height limited to 8192 px.');
});
