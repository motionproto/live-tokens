declare const __LIVE_TOKENS_STORAGE_SCOPE__: string | undefined;

const scope =
  typeof __LIVE_TOKENS_STORAGE_SCOPE__ !== 'undefined' && __LIVE_TOKENS_STORAGE_SCOPE__
    ? `${__LIVE_TOKENS_STORAGE_SCOPE__}-`
    : '';

let prefix = 'lt-';

export function configureEditor(opts: { storagePrefix?: string }) {
  if (opts.storagePrefix) prefix = opts.storagePrefix;
}

export function storageKey(name: string): string {
  return `${prefix}${scope}${name}`;
}
