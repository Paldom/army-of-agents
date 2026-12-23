import '@testing-library/jest-dom/vitest';

// Node 25 and later define their own `localStorage`, which is undefined unless
// node was given a file for it, and it hides the one jsdom provides.
if (!globalThis.localStorage) {
  const { jsdom } = globalThis as unknown as { jsdom: { window: Window } };
  Object.defineProperty(globalThis, 'localStorage', { value: jsdom.window.localStorage, configurable: true });
}
