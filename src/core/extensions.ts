// A saved widget version may carry its own code: a script that declares render(context) for the text the answer stores
// and preview(context) for what the page draws under the field. The inbox knows nothing about what that code formats.
//
// The code runs in QuickJS compiled to WebAssembly, one runtime per call. That is the one engine every runtime the inbox
// supports can start: Node, Bun, Deno and Cloudflare Workers have no shared child-process or VM API, and a WASM engine
// has no filesystem, no network, no timers and no host functions at all. It receives one JSON string and answers another.
import { isSealed } from './sealed.ts';
import type { WidgetExtension } from './types.ts';

/** Milliseconds one call may run before the interrupt handler stops it. */
export const EXTENSION_TIMEOUT_MS = 100;
export const EXTENSION_TIMEOUT_MIN_MS = 10;
export const EXTENSION_TIMEOUT_MAX_MS = 1000;
/** Bytes the engine may allocate for one call. */
export const EXTENSION_MEMORY_BYTES = 16 * 1024 * 1024;
export const EXTENSION_MEMORY_MIN_BYTES = 1024 * 1024;
export const EXTENSION_MEMORY_MAX_BYTES = 64 * 1024 * 1024;
/** The most the context JSON, and the returned text, may take. */
export const EXTENSION_CONTEXT_MAX_BYTES = 64 * 1024;
export const EXTENSION_OUTPUT_MAX_BYTES = 256 * 1024;
/** Milliseconds all the extensions of one answer may spend together. */
export const EXTENSION_ANSWER_BUDGET_MS = 250;

/** What the extension receives, as the JSON text of one object. */
export interface ExtensionContext {
  widget: { name: string; version: number };
  /** The answered values, never a field the inbox seals or hands out of band. */
  answer: Record<string, unknown>;
  /** The values the card placed the widget with, under the same rule. */
  placed: Record<string, unknown>;
  /** The response template the version stores, so a renderer may read it or ignore it. */
  response?: string;
  /** The when text the version stores. */
  when?: string;
}

export type ExtensionResult = { ok: true; value: string } | { ok: false; reason: string };

/**
 * The values an extension sees: a field the inbox seals or hands out of band is absent, by name, and so is any value
 * that arrived sealed. The answer and the placement both pass through this.
 */
export function extensionValues(hidden: ReadonlySet<string>, values: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) if (!hidden.has(key) && !isSealed(value)) clean[key] = value;
  return clean;
}

/** Clamp a number to a range, treating a value that is not a finite number as absent. */
export function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.min(max, Math.max(min, n));
}

type QuickJSModule = Awaited<ReturnType<typeof loadModule>>;

/** The engine loads on the first extension call and stays out of the request path until then. */
let modulePromise: Promise<QuickJSModule> | undefined;

async function loadModule(): Promise<import('quickjs-emscripten-core').QuickJSWASMModule> {
  const [{ newQuickJSWASMModuleFromVariant }, loaded] = await Promise.all([
    import('quickjs-emscripten-core'),
    import('@jitl/quickjs-wasmfile-release-sync'),
  ]);
  // The variant package is CommonJS, so a default import reaches its namespace without esModuleInterop.
  const variant = (loaded as { default?: unknown }).default ?? loaded;
  return newQuickJSWASMModuleFromVariant(variant as Parameters<typeof newQuickJSWASMModuleFromVariant>[0]);
}

const engine = (): Promise<QuickJSModule> => (modulePromise ??= loadModule());

const byteLength = (text: string): number => new TextEncoder().encode(text).length;

/** A reason the agent reads, with no stack and no source line quoted back. */
function reasonOf(dumped: unknown, fallback: string): string {
  if (dumped && typeof dumped === 'object') {
    const message = (dumped as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) return message.trim();
  }
  if (typeof dumped === 'string' && dumped.trim()) return dumped.trim();
  return fallback;
}

/**
 * Run one entry point of a widget version's extension. The result is either the returned text, or a reason the call
 * failed. The caller decides what a failure means; the inbox stores a failure line and never a half render.
 */
export async function runExtension(
  extension: WidgetExtension,
  entry: 'render' | 'preview',
  context: ExtensionContext,
  limits: { timeoutMs?: number } = {},
): Promise<ExtensionResult> {
  const timeoutMs = Math.min(
    clampNumber(limits.timeoutMs ?? extension.timeoutMs, EXTENSION_TIMEOUT_MS, EXTENSION_TIMEOUT_MIN_MS, EXTENSION_TIMEOUT_MAX_MS),
    EXTENSION_TIMEOUT_MAX_MS,
  );
  const memoryBytes = clampNumber(extension.memoryBytes, EXTENSION_MEMORY_BYTES, EXTENSION_MEMORY_MIN_BYTES, EXTENSION_MEMORY_MAX_BYTES);
  const input = JSON.stringify(context);
  if (byteLength(input) > EXTENSION_CONTEXT_MAX_BYTES) return { ok: false, reason: 'its input was larger than 64 KiB' };

  let QuickJS: QuickJSModule;
  try {
    QuickJS = await engine();
  } catch {
    return { ok: false, reason: 'the inbox could not load its renderer' };
  }

  const runtime = QuickJS.newRuntime();
  let interrupted = false;
  try {
    runtime.setMemoryLimit(memoryBytes);
    runtime.setMaxStackSize(256 * 1024);
    const deadline = performance.now() + timeoutMs;
    runtime.setInterruptHandler(() => {
      if (performance.now() < deadline) return false;
      interrupted = true;
      return true;
    });
    const vm = runtime.newContext();
    try {
      // The entry point becomes a global the host calls; the source sees no host object at all.
      const prepared = vm.evalCode(`${extension.source}\n;globalThis.__entry = typeof ${entry} === 'function' ? ${entry} : undefined;`);
      if (prepared.error) {
        const reason = reasonOf(vm.dump(prepared.error), `it could not be read`);
        prepared.error.dispose();
        return { ok: false, reason };
      }
      prepared.value?.dispose();
      const fn = vm.getProp(vm.global, '__entry');
      try {
        if (vm.typeof(fn) !== 'function') return { ok: false, reason: `it defines no ${entry} function` };
        const argument = vm.newString(input);
        try {
          const called = vm.callFunction(fn, vm.undefined, argument);
          if (called.error) {
            const reason = interrupted ? `it ran longer than ${timeoutMs} ms` : reasonOf(vm.dump(called.error), 'it threw an error');
            called.error.dispose();
            return { ok: false, reason };
          }
          try {
            const value = vm.dump(called.value);
            if (typeof value !== 'string') return { ok: false, reason: `its ${entry} function returned no text` };
            if (byteLength(value) > EXTENSION_OUTPUT_MAX_BYTES) return { ok: false, reason: 'its text was larger than 256 KiB' };
            return { ok: true, value };
          } finally {
            called.value.dispose();
          }
        } finally {
          argument.dispose();
        }
      } finally {
        fn.dispose();
      }
    } finally {
      vm.dispose();
    }
  } catch {
    return { ok: false, reason: interrupted ? `it ran longer than ${timeoutMs} ms` : 'the renderer stopped unexpectedly' };
  } finally {
    // A handle an error path left undisposed makes dispose throw; the result above is already decided.
    try { runtime.dispose(); } catch { /* the runtime is gone with the call */ }
  }
}
