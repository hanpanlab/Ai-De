// A page shown inside another one may be kept from its storage: then what the app keeps there lasts as long as the page.
for (const name of ['localStorage', 'sessionStorage'] as const) {
  try {
    window[name].setItem('ai-de.try', '1');
    window[name].removeItem('ai-de.try');
  } catch {
    const kept = new Map<string, string>();
    const value = {
      getItem: (k: string) => kept.get(k) ?? null,
      setItem: (k: string, v: string) => void kept.set(k, String(v)),
      removeItem: (k: string) => void kept.delete(k),
      clear: () => kept.clear(),
    };
    Object.defineProperty(window, name, { value, configurable: true });
  }
}
export {};
