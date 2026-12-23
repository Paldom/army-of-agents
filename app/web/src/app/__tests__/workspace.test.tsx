import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Docs } from '@/app/routes/Docs';
import { NeedsYou } from '@/app/routes/NeedsYou';
import { VoiceOverlay } from '@/app/voice/VoiceOverlay';
import { readToken } from '@/shared/api/client';
import { useUi } from '@/shared/store/ui';

const ask = {
  askId: 'q1', agent: 'scout', agentTitle: null, prompt: 'Which source is canonical?', options: [], evidence: [],
  gated: false, actionHash: null, policyVersion: null, blockedForMs: 1000, ageUnknown: false, createdAt: 0,
};
vi.setConfig({ testTimeout: 20_000 }); // a cold jsdom on a busy machine is slow, not broken
const calls: Array<{ url: string; body: unknown }> = [];

beforeEach(() => {
  calls.length = 0;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
    const reply = url === '/api/state' ? { needsYou: [ask], notices: [], agents: [] }
      : url === '/api/files' ? { root: '/p', entries: [{ path: 'docs/a.md', name: 'a.md', dir: false }] }
      : url.startsWith('/api/file?') ? {
          path: 'docs/a.md', content: '[the plan](./next%20steps.md#today) and [below](#here)',
          size: 1, modified: 0, language: 'markdown', readOnly: null,
        }
      : { ok: true };
    return new Response(JSON.stringify(reply), { status: 200 });
  });
});
afterEach(() => vi.unstubAllGlobals());

const mount = (ui: React.ReactNode) =>
  render(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>);

it('an ask without options can be answered in words', async () => {
  mount(<NeedsYou />);
  const answer = await screen.findByTestId('answer');
  expect(answer).toBeDisabled();
  await userEvent.type(screen.getByTestId('ask-text'), 'B2 ');
  await userEvent.click(answer);
  await waitFor(() => expect(calls.find((c) => c.url === '/api/asks/q1/answer')?.body).toEqual({ askId: 'q1', text: 'B2' }));
});

it('voice acts on what was just said, not on the command before it', async () => {
  let rec!: { onresult: (e: unknown) => void; onend: () => void };
  vi.stubGlobal('webkitSpeechRecognition', class {
    onresult = () => {}; onend = () => {}; onerror = () => {};
    constructor() { rec = this as never; }
    start() {} stop() {}
  });
  useUi.setState({ voiceOpen: true, view: 'needs' });
  mount(<VoiceOverlay />);
  for (const [said, view] of [['open backlog', 'backlog'], ['show status', 'status']] as const) {
    await userEvent.click(screen.getByText('Push to talk'));
    act(() => rec.onresult({ results: [[{ transcript: said }]] }));
    act(() => rec.onend());
    expect(useUi.getState().view).toBe(view);
  }
});

it('a link with a fragment opens the file it names; a link to a heading stays put', async () => {
  useUi.setState({ filePath: 'docs/a.md' });
  mount(<Docs />);
  await userEvent.click(await screen.findByText('below'));
  expect(useUi.getState().filePath).toBe('docs/a.md');
  await userEvent.click(screen.getByText('the plan'));
  expect(useUi.getState().filePath).toBe('docs/next steps.md');
});

it('the token is remembered and leaves the address bar', () => {
  window.history.replaceState(null, '', '/?token=abc');
  expect(readToken()).toBe('abc');
  expect(window.location.href).not.toContain('abc');
  expect(readToken()).toBe('abc');
});
