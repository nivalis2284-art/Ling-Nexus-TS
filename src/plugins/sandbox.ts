import releaseSync from '@jitl/quickjs-singlefile-browser-release-sync';
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
  type QuickJSRuntime,
} from 'quickjs-emscripten-core';
import { decodeJson, encodeJson } from './json.js';
import type { PluginHost, PluginPackage, PluginSandboxOptions } from './types.js';
import { parsePackage } from './validate.js';

const quickJS = newQuickJSWASMModuleFromVariant(releaseSync);
type GuestResult = { value?: QuickJSHandle; error?: QuickJSHandle };

function unwrap(context: QuickJSContext, result: GuestResult): QuickJSHandle {
  if (result.error) {
    let message = 'Guest execution failed';
    try {
      message = context.getString(result.error).slice(0, 2000);
    } finally {
      result.error.dispose();
    }
    throw new Error(message);
  }
  if (!result.value) throw new Error('Guest execution returned no value');
  return result.value;
}

function limit(value: number | undefined, fallback: number, label: string): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${label} must be a positive integer`);
  return value;
}

/** Each call uses a new bounded QuickJS runtime. No browser or Node globals are installed. */
export class PluginSandbox {
  private readonly timeoutMs: number;
  private readonly cpuTimeMs: number;
  private readonly memoryLimitBytes: number;
  private readonly maxResultBytes: number;
  private readonly maxHostCalls: number;

  constructor(options: PluginSandboxOptions = {}) {
    this.timeoutMs = limit(options.timeoutMs, 60_000, 'timeoutMs');
    this.cpuTimeMs = limit(options.cpuTimeMs, 5_000, 'cpuTimeMs');
    this.memoryLimitBytes = limit(options.memoryLimitBytes, 32 * 1024 * 1024, 'memoryLimitBytes');
    this.maxResultBytes = limit(options.maxResultBytes, 1024 * 1024, 'maxResultBytes');
    this.maxHostCalls = limit(options.maxHostCalls, 2_000, 'maxHostCalls');
  }

  async runCode(code: string, signal?: AbortSignal): Promise<unknown> {
    if (typeof code !== 'string') throw new Error('Code must be a string');
    return this.run(signal, async (context, runtime, helpers) => {
      const result = helpers.enter(() => unwrap(context, context.evalCode(code, 'code.js', { type: 'global' })));
      try {
        const state = context.getPromiseState(result);
        if (state.type === 'fulfilled') {
          if (!state.notAPromise) {
            state.value.dispose();
            throw new Error('Code must return a synchronous JSON value');
          }
          // For a non-promise this is the original handle, owned by the caller.
          return helpers.serialize(state.value);
        }
        if (state.type === 'rejected') state.error.dispose();
        throw new Error('Code must return a synchronous JSON value');
      } finally {
        result.dispose();
      }
    });
  }

  async invoke(pkgInput: PluginPackage, handler: string, input: unknown, host: PluginHost, signal?: AbortSignal): Promise<unknown> {
    // Installation checks required capabilities. Each invocation can receive a smaller host.
    const pkg = parsePackage(pkgInput);
    const manifest = pkg.manifest;
    const declared = [manifest.hooks, manifest.prompts, manifest.slots, manifest.subscriptions, manifest.services].some(map => Object.values(map ?? {}).includes(handler))
      || manifest.tools?.some(tool => tool.handler === handler) || manifest.actions?.some(action => action.handler === handler)
      || manifest.middleware?.some(item => item.handler === handler);
    if (!declared) throw new Error('Handler is not declared in the manifest');
    const granted = [...new Set([...manifest.capabilities ?? [], ...manifest.optionalCapabilities ?? []])]
      .filter(name => Object.hasOwn(host, name) && typeof host[name] === 'function');
    const inputJson = encodeJson(input, this.maxResultBytes);

    return this.run(signal, async (context, runtime, helpers) => {
      const deferreds = new Set<QuickJSDeferredPromise>();
      const pending = new Set<Promise<void>>();
      let active = true;
      let calls = 0;
      const bridge = context.newFunction('nexusHost', (nameHandle, inputHandle) => {
        if (context.typeof(nameHandle) !== 'string' || context.typeof(inputHandle) !== 'string') {
          throw new Error('Invalid host call');
        }
        const name = context.getString(nameHandle);
        if (!granted.includes(name)) throw new Error('Capability is not granted');
        if (++calls > this.maxHostCalls) throw new Error('Host call limit exceeded');
        const payload = decodeJson(context.getString(inputHandle), this.maxResultBytes);
        const deferred = context.newPromise();
        deferreds.add(deferred);
        const task = Promise.resolve()
          .then(async () => {
            helpers.check();
            if (!active) throw new Error('Sandbox execution has ended');
            return host[name]!(payload, helpers.hostSignal);
          })
          .then((value) => encodeJson(value, this.maxResultBytes))
          .then(
            (value) => {
              if (!active) return;
              const result = context.newString(value);
              try { deferred.resolve(result); } finally { result.dispose(); }
            },
            (error: unknown) => {
              if (!active) return;
              const message = error instanceof Error ? error.message : String(error);
              const result = context.newError(message.slice(0, 2000));
              try { deferred.reject(result); } finally { result.dispose(); }
            },
          );
        pending.add(task);
        void task.then(() => pending.delete(task), () => pending.delete(task));
        return deferred.handle;
      });
      let hostObject: QuickJSHandle | undefined;
      let plugin: QuickJSHandle | undefined;
      let fn: QuickJSHandle | undefined;
      let guestInput: QuickJSHandle | undefined;
      let result: QuickJSHandle | undefined;
      try {
        context.setProp(context.global, '__nexusBridge', bridge);
        hostObject = helpers.enter(() => unwrap(context, context.evalCode(`
          ((bridge, keys, maxLength) => {
            const stringify = JSON.stringify;
            const parse = JSON.parse;
            const api = Object.create(null);
            for (const key of keys) {
              api[key] = (value) => {
                const encoded = stringify(value, (_key, item) => {
                  if (typeof item === 'function' || typeof item === 'symbol' || typeof item === 'bigint' || (typeof item === 'number' && !Number.isFinite(item))) {
                    throw new Error('Value is not JSON serializable');
                  }
                  return item;
                });
                if (encoded === undefined) throw new Error('Value is not JSON serializable');
                if (encoded.length > maxLength) throw new Error('JSON value exceeds size limit');
                return bridge(key, encoded).then(parse);
              };
            }
            delete globalThis.__nexusBridge;
            return Object.freeze(api);
          })(globalThis.__nexusBridge, ${JSON.stringify(granted)}, ${this.maxResultBytes})
        `, 'host.js', { type: 'global' })));
        helpers.enter(() => unwrap(context, context.evalCode(pkg.source, `${manifest.id}.js`, { type: 'global' }))).dispose();
        plugin = helpers.enter(() => context.getProp(context.global, 'nexusPlugin'));
        if (context.typeof(plugin) !== 'object') throw new Error('Plugin must assign globalThis.nexusPlugin');
        fn = helpers.enter(() => context.getProp(plugin!, handler));
        if (context.typeof(fn) !== 'function') throw new Error(`Plugin handler not found: ${handler}`);
        guestInput = helpers.parse(inputJson);
        result = helpers.enter(() => unwrap(context, context.callFunction(fn!, plugin!, guestInput!, hostObject!)));
        return await helpers.resolve(result, pending);
      } catch (error) {
        await helpers.wait(pending);
        throw error;
      } finally {
        active = false;
        result?.dispose();
        guestInput?.dispose();
        fn?.dispose();
        plugin?.dispose();
        hostObject?.dispose();
        bridge.dispose();
        for (const deferred of deferreds) deferred.dispose();
      }
    });
  }

  private async run(
    signal: AbortSignal | undefined,
    callback: (context: QuickJSContext, runtime: QuickJSRuntime, helpers: {
      check: () => void;
      enter: <T>(operation: () => T) => T;
      hostSignal: AbortSignal;
      wait: (pending: Set<Promise<void>>) => Promise<void>;
      serialize: (value: QuickJSHandle) => unknown;
      parse: (value: string) => QuickJSHandle;
      resolve: (value: QuickJSHandle, pending: Set<Promise<void>>) => Promise<unknown>;
    }) => Promise<unknown>,
  ): Promise<unknown> {
    const deadline = Date.now() + this.timeoutMs;
    let remainingCpuMs = this.cpuTimeMs;
    let cpuDeadline = Number.POSITIVE_INFINITY;
    let cpuInterrupted = false;
    const check = () => {
      if (signal?.aborted) throw new Error('Sandbox execution aborted');
      if (Date.now() >= deadline) throw new Error('Sandbox execution timed out');
      if (cpuInterrupted || remainingCpuMs <= 0) throw new Error('Sandbox CPU time limit exceeded');
    };
    check();
    const module = await quickJS;
    check();
    const runtime = module.newRuntime();
    let context: QuickJSContext;
    try {
      runtime.setMemoryLimit(this.memoryLimitBytes);
      runtime.setMaxStackSize(512 * 1024);
      runtime.setInterruptHandler(() => {
        if (signal?.aborted || Date.now() >= deadline) return true;
        if (Date.now() >= cpuDeadline) {
          cpuInterrupted = true;
          return true;
        }
        return false;
      });
      context = runtime.newContext();
    } catch (error) {
      runtime.dispose();
      throw error;
    }
    const enter = <T>(operation: () => T): T => {
      check();
      const start = performance.now();
      cpuDeadline = Date.now() + remainingCpuMs;
      try {
        return operation();
      } finally {
        remainingCpuMs -= performance.now() - start;
        cpuDeadline = Number.POSITIVE_INFINITY;
      }
    };
    let serializer: QuickJSHandle | undefined;
    let parser: QuickJSHandle | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stop: (() => void) | undefined;
    const stopped = new Promise<void>((resolve) => { stop = resolve; });
    const hostAbort = new AbortController();
    const abort = () => { hostAbort.abort(); stop?.(); };
    signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(abort, Math.max(0, deadline - Date.now()));
    try {
      // Capture the JSON intrinsics before evaluating any untrusted source.
      serializer = enter(() => unwrap(context, context.evalCode(`
        ((stringify, maxLength) => (value) => {
          const encoded = stringify(value, (_key, item) => {
            if (typeof item === 'function' || typeof item === 'symbol' || typeof item === 'bigint' || (typeof item === 'number' && !Number.isFinite(item))) {
              throw new Error('Value is not JSON serializable');
            }
            return item;
          });
          if (encoded === undefined) throw new Error('Value is not JSON serializable');
          if (encoded.length > maxLength) throw new Error('JSON value exceeds size limit');
          return encoded;
        })(JSON.stringify, ${this.maxResultBytes})
      `, 'json.js', { type: 'global' })));
      parser = enter(() => unwrap(context, context.evalCode('JSON.parse', 'json.js', { type: 'global' })));
      const serialize = (value: QuickJSHandle): unknown => {
        const encoded = enter(() => unwrap(context, context.callFunction(serializer!, context.undefined, value)));
        try { return decodeJson(context.getString(encoded), this.maxResultBytes); } finally { encoded.dispose(); }
      };
      const parse = (value: string): QuickJSHandle => {
        const string = context.newString(value);
        try { return enter(() => unwrap(context, context.callFunction(parser!, context.undefined, string))); } finally { string.dispose(); }
      };
      const resolve = async (value: QuickJSHandle, pending: Set<Promise<void>>): Promise<unknown> => {
        for (;;) {
          check();
          const state = context.getPromiseState(value);
          if (state.type === 'fulfilled') {
            if (pending.size > 0) {
              if (!state.notAPromise) state.value.dispose();
              await Promise.race([...pending, stopped]);
              continue;
            }
            if (state.notAPromise) return serialize(state.value);
            try { return serialize(state.value); } finally { state.value.dispose(); }
          }
          if (state.type === 'rejected') {
            if (pending.size > 0) {
              state.error.dispose();
              await Promise.race([...pending, stopped]);
              continue;
            }
            throw enter(() => unwrap(context, { error: state.error }));
          }
          const jobs = enter(() => runtime.executePendingJobs(100));
          if (jobs.error) throw enter(() => unwrap(context, { error: jobs.error }));
          if (jobs.value > 0) continue;
          if (pending.size === 0) throw new Error('Plugin promise cannot make progress');
          await Promise.race([...pending, stopped]);
        }
      };
      const wait = async (pending: Set<Promise<void>>) => {
        while (pending.size > 0) {
          check();
          await Promise.race([...pending, stopped]);
        }
      };
      const result = await callback(context, runtime, {check, enter, hostSignal: hostAbort.signal, wait, serialize, parse, resolve});
      check();
      return result;
    } catch (error) {
      check();
      throw error;
    } finally {
      hostAbort.abort();
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      parser?.dispose();
      serializer?.dispose();
      context.dispose();
      runtime.dispose();
    }
  }
}
