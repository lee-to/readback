import { useCallback, useSyncExternalStore } from "react";

const changes = new EventTarget();
const memory = new Map<string, string>();

export function useDraft(review: string, revision: string, target: string) {
  const key = "readback.draft:" + JSON.stringify([review, revision, target]);
  const subscribe = useCallback((notify: () => void) => {
    changes.addEventListener(key, notify);
    return () => changes.removeEventListener(key, notify);
  }, [key]);
  function read() {
    if (memory.has(key)) return memory.get(key)!;
    try { return sessionStorage.getItem(key) ?? ""; } catch { return ""; }
  }
  const text = useSyncExternalStore(subscribe, read);
  function set(value: string) {
    try {
      if (value) sessionStorage.setItem(key, value);
      else sessionStorage.removeItem(key);
      memory.delete(key);
    } catch { memory.set(key, value); }
    changes.dispatchEvent(new Event(key));
  }
  return { text, set, clearSubmitted() { if (read() === text) set(""); } };
}
