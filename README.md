# Project Orbit Beta

Local-first plugin toolbox host. One desktop shell, many swappable capabilities.

Plugins are **single-file ESM bundles** loaded from a URL at runtime. All data stays on the
machine (IndexedDB). No backend, no account, no telemetry.

> Status: v0.3.3 beta. The v0.4 platform hardening plan lives in
> [docs/V0.4-PLAN.md](docs/V0.4-PLAN.md).

---

## Features

- **Hot-swappable plugins** — install by pasting a URL; load, mount, unmount without rebuilding the host
- **Offline-friendly loading** — URL import → blob import → CDN mirror → local cache fallback
- **Local persistence** — IndexedDB envelopes scoped per plugin, with backup / restore
- **Style isolation** — plugins render inside a shadow root; host CSS stays clean
- **Event bus** — synchronous plugin-to-plugin messaging
- **Desktop shell** — Electron with `contextIsolation`, `sandbox`, no `nodeIntegration`
- **Operations pane** — storage probe, audit log, plugin cache management

---

## Architecture

```
Electron main (electron/main.cjs)
  └─ React host (src/App.tsx)
       ├─ PluginContainer      mount / unmount lifecycle
       ├─ pluginLoader         URL → import → blob → CDN → cache
       ├─ contextFactory       storage + eventBus + theme
       └─ storageManager       IndexedDB (idb)
```

Plugins receive an `IAppContext` and implement `IPlugin`:

```ts
interface IPlugin {
  id: string;
  name: string;
  version: string;
  mount(container: HTMLElement, context: IAppContext): void | Promise<void>;
  unmount(container: HTMLElement): void | Promise<void>;
}
```

---

## Quick start

```bash
npm install
npm run dev          # browser at http://localhost:5173
npm run desktop:dev  # Electron window
```

Production build:

```bash
npm run build
npm run desktop:build   # Windows NSIS installer
```

> `npm install` downloads the Electron binary. In CI / headless environments set
> `ELECTRON_SKIP_BINARY_DOWNLOAD=1`.

---

## Scripts

| Script | Purpose |
|---|---|
| `npm run dev` | Vite dev server |
| `npm run build` | Type check + production bundle |
| `npm run preview` | Preview the production bundle |
| `npm run typecheck` | `tsc -b` |
| `npm run lint` | ESLint |
| `npm test` | Vitest (single run) |
| `npm run test:watch` | Vitest watch mode |
| `npm run format` | Prettier write |
| `npm run desktop:dev` | Electron + Vite together |
| `npm run desktop:build` | Windows NSIS installer |

---

## Installing a plugin

1. Open the **Workspace** pane
2. Paste a plugin URL, for example:
   - `https://github.com/<owner>/<repo>` (host expands to `main/dist/plugin.js`)
   - `https://raw.githubusercontent.com/<owner>/<repo>/<ref>/dist/plugin.js`
   - `https://cdn.jsdelivr.net/gh/<owner>/<repo>@<ref>/dist/plugin.js`
3. Optional: convert between raw GitHub and jsDelivr with the URL mode selector
4. Click **Install**

The host validates the module export, caches the source in IndexedDB, and adds it to the
installed list.

---

## Plugin authoring (v0.4 target)

A plugin is built to a single `dist/plugin.js` (ESM). React and the SDK are externalized.

```ts
import type { IPlugin, IAppContext } from '@toolbox/sdk';

const plugin: IPlugin = {
  id: 'com.example.notes',
  name: 'Notes',
  version: '1.0.0',
  mount(container, context) {
    // render into container
  },
  unmount(container) {
    // clean up roots, listeners, timers
  }
};

export default plugin;
```

Storage is scoped by plugin id:

```ts
await context.storage.save('tasks', tasks, '1.0.0');
const tasks = await context.storage.get('tasks');
```

v0.4 adds `orbit.plugin.json` (permissions, host compatibility) and `context.styles.attach()`.
See [docs/V0.4-PLAN.md](docs/V0.4-PLAN.md).

---

## Security model

The host currently treats installed plugins as **trusted code**. A plugin runs with the same
privileges as the app and can read all IndexedDB data.

v0.4 introduces a manifest and a permission model (storage / events / network). Until then,
only install plugins you trust.

---

## Project structure

```
src/
  App.tsx                 host UI (workspace / installed / operations)
  components/             PluginContainer, ErrorBoundary
  core/
    pluginLoader.ts       fetch, import, cache, sandbox wrapper
    storageManager.ts     IndexedDB envelopes, backup, audit
    eventBus.ts           plugin event bus
    contextFactory.ts     per-plugin context
sdk/                      local SDK types (@toolbox/sdk)
electron/                 main + preload
test/                     Vitest tests
docs/V0.4-PLAN.md         platform roadmap
```

---

## Roadmap

See [docs/V0.4-PLAN.md](docs/V0.4-PLAN.md) for the full plan:

- Plugin manifest + permissions
- Remove the global `Node.prototype` patch; shadow-container mount
- Event Bus v1 (envelope, TTL, dedupe, request/result)
- Storage versioning, backup v2
- Multi-plugin tabs, split view, pop-out windows

---

## License

MIT
