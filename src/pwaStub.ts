// Stands in for `virtual:pwa-register` under Vitest, which has no PWA plugin.
export const registerSW = (_options?: unknown) => async (): Promise<void> => {};
