// Render one panel and run its effects, leaving child components as inspectable elements.
export function createPanelRenderer() {
  const slots = [];
  let cursor = 0;
  let pending = [];
  let changed;
  const sameDeps = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  const react = {
    Fragment: Symbol("Fragment"),
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    memo: (component) => component,
    useState(initial) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = typeof initial === "function" ? initial() : initial;
      return [slots[i], (update) => {
        const value = typeof update === "function" ? update(slots[i]) : update;
        if (Object.is(value, slots[i])) return;
        slots[i] = value;
        changed?.();
      }];
    },
    useRef(initial) {
      const i = cursor++;
      return slots[i] ??= { current: initial };
    },
    useMemo(fn, deps) {
      const i = cursor++;
      if (!sameDeps(slots[i]?.deps, deps)) slots[i] = { deps, value: fn() };
      return slots[i].value;
    },
    useCallback: (fn, deps) => react.useMemo(() => fn, deps),
    useEffect(fn, deps) {
      const i = cursor++;
      if (sameDeps(slots[i]?.deps, deps)) return;
      pending.push(() => {
        slots[i]?.cleanup?.();
        slots[i] = { deps, cleanup: fn() };
      });
    },
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
  };
  return {
    react,
    async renderUntil(render, ready) {
      for (let step = 0; step < 100; step++) {
        const update = new Promise((resolve) => { changed = resolve; });
        cursor = 0;
        const tree = render();
        for (const effect of pending) effect();
        pending = [];
        if (ready(tree)) return tree;
        await update;
      }
      throw new Error("Panel did not settle after 100 renders");
    },
    cleanup() {
      for (const slot of slots) slot?.cleanup?.();
    },
  };
}
