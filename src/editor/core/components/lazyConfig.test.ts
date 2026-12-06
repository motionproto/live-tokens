// @vitest-environment happy-dom
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { get } from 'svelte/store';
import { createHash } from 'node:crypto';
import { configureEditor, storageKey } from '../store/editorConfig';
import { route, navigate, init as initRouter } from '../routing/router';

const scope = createHash('sha256').update(process.cwd()).digest('hex').slice(0, 8);

describe('storage keys', () => {
  it('carry the project root scope, so projects on one origin keep their state apart', () => {
    expect(storageKey('editor-state')).toBe(`lt-${scope}-editor-state`);
  });

  it('reflect the prefix at call time, not at module-load time', () => {
    configureEditor({ storagePrefix: 'test-' });
    expect(storageKey('editor-state')).toBe(`test-${scope}-editor-state`);
    configureEditor({ storagePrefix: 'lt-' });
  });
});

describe('m9 — navigate() emits exactly one route store update', () => {
  beforeEach(() => {
    // Pin a stable starting route. Router.init() is idempotent; calling it
    // here is safe even if some earlier test already initialised it.
    initRouter();
    // Reset history pushState side effects to a clean state by overwriting
    // the current route to '/'.
    history.replaceState(null, '', '/');
    route.set('/');
  });

  it('produces a single store write per navigate() call', () => {
    const sub = vi.fn();
    const unsub = route.subscribe(sub);
    sub.mockClear(); // drop the immediate-emit on subscribe

    navigate('/foo');
    expect(sub).toHaveBeenCalledTimes(1);
    expect(get(route)).toBe('/foo');

    unsub();
  });
});
