// xs.js - XS Browser SDK
// Usage:
//   <script src="https://static.xslang.org/xs.js"></script>
//   <script>
//     const xs = await loadXS()
//     const out = await xs.run(`println("hello world")`)
//   </script>
//
// Options (all optional):
//   wasmUrl       override xs.wasm location
//   fs            { files: { path: string|Uint8Array } } preload
//                 OR a custom VFS implementing open/read/write/seek/close
//   persist       string, enable IndexedDB-backed VFS under this db name
//   worker        true, run the wasm in a Web Worker (non-blocking main thread,
//                 required for async stdin)
//   stdout(line)  callback per line of stdout
//   stderr(line)  callback per line of stderr
//   stdin         sync () => string | async () => Promise<string>
//                 (async only works in worker mode with SAB/Atomics)
//   env           { KEY: "value" } passed through WASI environ
//   imports       extra wasm imports (merged into `env` and top-level)

(function() {
  "use strict";

  // ---- Virtual Filesystem ----

  class VFS {
    constructor(preload) {
      this.files = new Map();
      this.fds = new Map();
      this.nextFd = 4;
      if (preload) {
        for (const [path, content] of Object.entries(preload)) {
          this.writeFile(path, content);
        }
      }
    }

    writeFile(path, content) {
      path = this._norm(path);
      if (typeof content === "string") content = new TextEncoder().encode(content);
      this.files.set(path, new Uint8Array(content));
      this._onWrite && this._onWrite(path);
    }

    readFile(path) {
      path = this._norm(path);
      const data = this.files.get(path);
      return data ? new TextDecoder().decode(data) : null;
    }

    listFiles() { return Array.from(this.files.keys()); }
    deleteFile(path) {
      path = this._norm(path);
      const ok = this.files.delete(path);
      if (ok) this._onDelete && this._onDelete(path);
      return ok;
    }

    open(path, flags) {
      path = this._norm(path);
      let data = this.files.get(path);
      if (!data) {
        if (flags & 1) { data = new Uint8Array(0); this.files.set(path, data); }
        else return -1;
      }
      const fd = this.nextFd++;
      this.fds.set(fd, { path, data, pos: 0, dirty: false });
      return fd;
    }

    read(fd, buf, len) {
      const e = this.fds.get(fd);
      if (!e) return 0;
      const n = Math.min(len, e.data.length - e.pos);
      if (n <= 0) return 0;
      buf.set(e.data.subarray(e.pos, e.pos + n));
      e.pos += n;
      return n;
    }

    write(fd, data) {
      const e = this.fds.get(fd);
      if (!e) return 0;
      const needed = e.pos + data.length;
      if (needed > e.data.length) {
        const grown = new Uint8Array(needed);
        grown.set(e.data);
        e.data = grown;
        this.files.set(e.path, e.data);
      }
      e.data.set(data, e.pos);
      e.pos += data.length;
      e.dirty = true;
      return data.length;
    }

    seek(fd, offset, whence) {
      const e = this.fds.get(fd);
      if (!e) return -1;
      if (whence === 0) e.pos = offset;
      else if (whence === 1) e.pos += offset;
      else if (whence === 2) e.pos = e.data.length + offset;
      if (e.pos < 0) e.pos = 0;
      return e.pos;
    }

    close(fd) {
      const e = this.fds.get(fd);
      if (e && e.dirty && this._onWrite) this._onWrite(e.path);
      return this.fds.delete(fd);
    }
    filesize(fd) { const e = this.fds.get(fd); return e ? e.data.length : 0; }
    _norm(p) { while (p.startsWith("/")) p = p.slice(1); return p; }
  }

  // ---- IndexedDB-backed VFS ----

  function openIDB(dbName) {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(dbName, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains("files"))
          req.result.createObjectStore("files");
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function idbAll(db) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction("files", "readonly");
      const store = tx.objectStore("files");
      const out = {};
      const req = store.openCursor();
      req.onsuccess = () => {
        const c = req.result;
        if (!c) return resolve(out);
        out[c.key] = c.value;
        c.continue();
      };
      req.onerror = () => reject(req.error);
    });
  }

  function idbPut(db, key, value) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction("files", "readwrite");
      tx.objectStore("files").put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  function idbDel(db, key) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction("files", "readwrite");
      tx.objectStore("files").delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  class PersistentVFS extends VFS {
    constructor(dbName, preload) {
      super();
      this.dbName = dbName;
      this._db = null;
      this._pending = new Map();
      this._flushTimer = null;
      this._readyPromise = this._init(preload);
    }

    async _init(preload) {
      this._db = await openIDB(this.dbName);
      const stored = await idbAll(this._db);
      for (const [path, data] of Object.entries(stored)) {
        this.files.set(path, new Uint8Array(data));
      }
      if (preload) {
        for (const [path, content] of Object.entries(preload)) {
          if (!this.files.has(this._norm(path))) this.writeFile(path, content);
        }
      }
      this._onWrite = (p) => this._schedule(p, "put");
      this._onDelete = (p) => this._schedule(p, "del");
    }

    ready() { return this._readyPromise; }

    _schedule(path, op) {
      this._pending.set(path, op);
      if (this._flushTimer) return;
      this._flushTimer = setTimeout(() => this._flush(), 50);
    }

    async _flush() {
      this._flushTimer = null;
      const ops = Array.from(this._pending.entries());
      this._pending.clear();
      for (const [path, op] of ops) {
        try {
          if (op === "put") await idbPut(this._db, path, this.files.get(path));
          else             await idbDel(this._db, path);
        } catch (e) { /* best-effort */ }
      }
    }
  }

  // ---- Exit signal ----

  class XSExit { constructor(code) { this.code = code; } }

  // ---- WASI layer ----

  function buildWasi(vfs, config, stdinCtx) {
    const onStdout = config.stdout || (() => {});
    const onStderr = config.stderr || (() => {});
    const onStdin  = config.stdin  || null;
    const envVars  = config.env    || {};

    let memory = null;
    let stdoutBuf = "";
    let stderrBuf = "";
    let stdinRem  = "";  // sync mode leftover bytes
    let currentArgs = ["xs"];

    function mem() { return new Uint8Array(memory.buffer); }
    function view() { return new DataView(memory.buffer); }

    function flushLine(buf, cb) {
      let idx;
      while ((idx = buf.indexOf("\n")) !== -1) {
        cb(buf.slice(0, idx));
        buf = buf.slice(idx + 1);
      }
      return buf;
    }

    function envEntries() {
      return Object.entries(envVars).map(([k, v]) => k + "=" + v);
    }

    const wasi = {
      args_sizes_get(argcPtr, bufSizePtr) {
        const v = view();
        v.setUint32(argcPtr, currentArgs.length, true);
        let sz = 0;
        for (const a of currentArgs) sz += new TextEncoder().encode(a).length + 1;
        v.setUint32(bufSizePtr, sz, true);
        return 0;
      },
      args_get(argvPtr, argvBufPtr) {
        const v = view(); const m = mem();
        let off = argvBufPtr;
        for (let i = 0; i < currentArgs.length; i++) {
          v.setUint32(argvPtr + i * 4, off, true);
          const enc = new TextEncoder().encode(currentArgs[i]);
          m.set(enc, off);
          m[off + enc.length] = 0;
          off += enc.length + 1;
        }
        return 0;
      },
      environ_sizes_get(countPtr, sizePtr) {
        const entries = envEntries();
        const v = view();
        v.setUint32(countPtr, entries.length, true);
        let sz = 0;
        for (const e of entries) sz += new TextEncoder().encode(e).length + 1;
        v.setUint32(sizePtr, sz, true);
        return 0;
      },
      environ_get(envPtr, envBufPtr) {
        const entries = envEntries();
        const v = view(); const m = mem();
        let off = envBufPtr;
        for (let i = 0; i < entries.length; i++) {
          v.setUint32(envPtr + i * 4, off, true);
          const enc = new TextEncoder().encode(entries[i]);
          m.set(enc, off);
          m[off + enc.length] = 0;
          off += enc.length + 1;
        }
        return 0;
      },
      fd_write(fd, iovPtr, iovLen, nwrittenPtr) {
        const v = view(); const m = mem();
        let total = 0;
        for (let i = 0; i < iovLen; i++) {
          const ptr = v.getUint32(iovPtr + i * 8, true);
          const len = v.getUint32(iovPtr + i * 8 + 4, true);
          const bytes = m.slice(ptr, ptr + len);
          if (fd === 1) {
            stdoutBuf += new TextDecoder().decode(bytes);
            stdoutBuf = flushLine(stdoutBuf, onStdout);
          } else if (fd === 2) {
            stderrBuf += new TextDecoder().decode(bytes);
            stderrBuf = flushLine(stderrBuf, onStderr);
          } else {
            vfs.write(fd, bytes);
          }
          total += len;
        }
        v.setUint32(nwrittenPtr, total, true);
        return 0;
      },
      fd_read(fd, iovPtr, iovLen, nreadPtr) {
        const v = view(); const m = mem();
        let total = 0;
        if (fd === 0) {
          // stdin: flush any pending output first so prompts show up
          if (stdoutBuf) { onStdout(stdoutBuf); stdoutBuf = ""; }
          if (stderrBuf) { onStderr(stderrBuf); stderrBuf = ""; }

          let input = stdinRem;
          if (!input) {
            if (stdinCtx && stdinCtx.blockingRead) {
              input = stdinCtx.blockingRead();
            } else if (onStdin) {
              const r = onStdin();
              if (r && typeof r.then === "function") {
                // async stdin in main-thread mode: can't block, so skip.
                // Worker mode plumbs this through stdinCtx.blockingRead instead.
                input = "";
              } else {
                input = r || "";
              }
            }
            if (input && !input.endsWith("\n")) input += "\n";
          }

          if (input) {
            const enc = new TextEncoder().encode(input);
            const ptr = v.getUint32(iovPtr, true);
            const len = v.getUint32(iovPtr + 4, true);
            const n = Math.min(enc.length, len);
            m.set(enc.subarray(0, n), ptr);
            total = n;
            stdinRem = n < enc.length
              ? new TextDecoder().decode(enc.subarray(n))
              : "";
          }
          v.setUint32(nreadPtr, total, true);
          return 0;
        }
        for (let i = 0; i < iovLen; i++) {
          const ptr = v.getUint32(iovPtr + i * 8, true);
          const len = v.getUint32(iovPtr + i * 8 + 4, true);
          const buf = m.subarray(ptr, ptr + len);
          const n = vfs.read(fd, buf, len);
          total += n;
          if (n < len) break;
        }
        v.setUint32(nreadPtr, total, true);
        return 0;
      },
      fd_seek(fd, offsetBigInt, whence, newOffsetPtr) {
        if (fd <= 2) return 0;
        const pos = vfs.seek(fd, Number(offsetBigInt), whence);
        if (pos < 0) return 8;
        view().setBigUint64(newOffsetPtr, BigInt(pos), true);
        return 0;
      },
      fd_close(fd) {
        if (fd <= 3) return 0;
        return vfs.close(fd) ? 0 : 8;
      },
      fd_fdstat_get(fd, ptr) {
        const v = view();
        v.setUint8(ptr, fd <= 2 ? 2 : 4);
        v.setUint16(ptr + 2, 0, true);
        v.setBigUint64(ptr + 8, 0n, true);
        v.setBigUint64(ptr + 16, 0n, true);
        return 0;
      },
      fd_prestat_get(fd, ptr) {
        if (fd === 3) {
          const v = view();
          v.setUint32(ptr, 0, true);
          v.setUint32(ptr + 4, 1, true);
          return 0;
        }
        return 8;
      },
      fd_prestat_dir_name(fd, pathPtr) {
        if (fd === 3) { mem()[pathPtr] = 47; return 0; }
        return 8;
      },
      path_open(dirfd, dirflags, pathPtr, pathLen, oflags, rightsBase, rightsInheriting, fdflags, fdOut) {
        const path = new TextDecoder().decode(mem().slice(pathPtr, pathPtr + pathLen));
        const fd = vfs.open(path, oflags);
        if (fd < 0) return 44;
        view().setUint32(fdOut, fd, true);
        return 0;
      },
      fd_filestat_get(fd, ptr) {
        const v = view();
        for (let i = 0; i < 64; i++) v.setUint8(ptr + i, 0);
        if (fd <= 2) {
          v.setUint8(ptr + 16, 2);
        } else {
          v.setUint8(ptr + 16, 4);
          v.setBigUint64(ptr + 32, BigInt(vfs.filesize(fd)), true);
        }
        return 0;
      },
      clock_time_get(clockId, precision, timePtr) {
        view().setBigUint64(timePtr, BigInt(Math.round(performance.now() * 1e6)), true);
        return 0;
      },
      proc_exit(code) {
        if (stdoutBuf) { onStdout(stdoutBuf); stdoutBuf = ""; }
        if (stderrBuf) { onStderr(stderrBuf); stderrBuf = ""; }
        throw new XSExit(code);
      },
      random_get(ptr, len) {
        crypto.getRandomValues(mem().subarray(ptr, ptr + len));
        return 0;
      },
      path_filestat_get() { return 52; },
      path_unlink_file() { return 52; },
      path_rename() { return 52; },
      path_create_directory() { return 52; },
      path_remove_directory() { return 52; },
      path_readlink() { return 52; },
      fd_readdir() { return 52; },
      poll_oneoff(inPtr, outPtr, nsubs, neventsPtr) {
        const v = view(); const m = mem();
        const stash = (text) => {
          if (!text) return;
          if (!text.endsWith("\n")) text += "\n";
          stdinRem = stdinRem ? stdinRem + text : text;
        };
        const blocking = () => {
          if (stdinRem) return "";
          if (stoutCtxFlush()) {/* no-op */}
          if (stdinCtx && stdinCtx.blockingRead) return stdinCtx.blockingRead();
          if (onStdin) {
            const r = onStdin();
            if (r && typeof r.then === "function") return "";
            return r || "";
          }
          return "";
        };
        return pollOneoff(v, m, inPtr, outPtr, nsubs, neventsPtr, {
          blockingStdin: blocking,
          stashStdin: stash,
          sleepMs: _sleepMs,
        });
      },
      sched_yield() { return 0; },
    };

    function stoutCtxFlush() {
      if (stdoutBuf) { onStdout(stdoutBuf); stdoutBuf = ""; }
      if (stderrBuf) { onStderr(stderrBuf); stderrBuf = ""; }
      return true;
    }

    if (config.wasi) {
      for (const [k, fn] of Object.entries(config.wasi)) {
        if (typeof fn === "function") wasi[k] = fn;
      }
    }

    return {
      wasi,
      setMemory(m) { memory = m; },
      setArgs(a) { currentArgs = a; },
      flush() {
        if (stdoutBuf) { onStdout(stdoutBuf); stdoutBuf = ""; }
        if (stderrBuf) { onStderr(stderrBuf); stderrBuf = ""; }
      },
      resetBuffers() { stdoutBuf = ""; stderrBuf = ""; stdinRem = ""; },
    };
  }

  // ---- Module cache (compile once, instantiate many) ----

  const DEFAULT_WASM_URL = "https://static.xslang.org/xs.wasm";
  const moduleCache = new Map();

  async function getModule(url) {
    if (moduleCache.has(url)) return moduleCache.get(url);
    let mod;
    try {
      mod = await WebAssembly.compileStreaming(fetch(url));
    } catch (e) {
      const resp = await fetch(url);
      if (!resp.ok) throw new Error("failed to fetch " + url + ": " + resp.status);
      mod = await WebAssembly.compile(await resp.arrayBuffer());
    }
    moduleCache.set(url, mod);
    return mod;
  }

  // ---- Sleep impl ----

  let _sleepBuf = null;
  try { _sleepBuf = new Int32Array(new SharedArrayBuffer(4)); } catch (e) {}
  function _sleepMs(ms) {
    if (ms <= 0) return;
    if (_sleepBuf) Atomics.wait(_sleepBuf, 0, 0, ms);
    else { const end = performance.now() + ms; while (performance.now() < end) {} }
  }

  // ---- poll_oneoff helpers ----
  //
  // wasi subscription_t (48 bytes):
  //   u64 userdata          @ 0
  //   u8  tag               @ 8     (0=clock, 1=fd_read, 2=fd_write)
  //   --- 7 bytes pad ---
  //   union body starts     @ 16
  //     clock:  u32 id @16, u64 timeout_ns @24, u64 precision @32, u16 flags @40
  //     fd_rw:  u32 fd @16
  //
  // event_t (32 bytes):
  //   u64 userdata          @ 0
  //   u16 errno             @ 8
  //   u8  type              @ 10    (0=clock, 1=fd_read, 2=fd_write)
  //   --- pad to 16 ---
  //   fd_readwrite payload starts @ 16
  //     u64 nbytes @16, u16 flags @24
  //
  // Walks the subscription array, fires fd_write / non-stdin fd_read events
  // immediately (regular files in this VFS are always ready), routes a stdin
  // fd_read through the supplied blocking-stdin callback, and sleeps for the
  // shortest clock subscription. Returns 0 on success and writes nevents.
  function pollOneoff(view, mem, inPtr, outPtr, nsubs, neventsPtr, ctx) {
    let written = 0;
    let minSleepMs = Infinity;
    let stdinSub = -1;          // index of an fd_read on fd 0, if any
    const subs = [];

    for (let i = 0; i < nsubs; i++) {
      const off = inPtr + i * 48;
      const ud = view.getBigUint64(off, true);
      const tag = mem[off + 8];
      subs.push({ off, ud, tag });

      if (tag === 0) {
        // Clock. Spec stores id as u32 but only 1 byte is meaningful for our
        // purposes; treat the timeout as nanoseconds and convert.
        const id = view.getUint32(off + 16, true);
        const timeoutNs = view.getBigUint64(off + 24, true);
        const flags = view.getUint16(off + 40, true);
        let waitMs;
        if (flags & 1) {
          // ABSTIME against the same clock we report from clock_time_get.
          // Both monotonic and realtime are simulated from performance.now()
          // here so subtract current time.
          const now = BigInt(Math.round(performance.now() * 1e6));
          waitMs = Number(timeoutNs > now ? (timeoutNs - now) : 0n) / 1e6;
        } else {
          waitMs = Number(timeoutNs) / 1e6;
        }
        if (waitMs < minSleepMs) minSleepMs = waitMs;
        subs[i].clockId = id;
      } else if (tag === 1) {
        const fd = view.getUint32(off + 16, true);
        subs[i].fd = fd;
        if (fd === 0) stdinSub = i;
      } else if (tag === 2) {
        subs[i].fd = view.getUint32(off + 16, true);
      }
    }

    function emit(sub, type, err, nbytes) {
      const eo = outPtr + written * 32;
      for (let k = 0; k < 32; k++) mem[eo + k] = 0;
      view.setBigUint64(eo, sub.ud, true);
      view.setUint16(eo + 8, err, true);
      mem[eo + 10] = type;
      if (type === 1 || type === 2) {
        view.setBigUint64(eo + 16, BigInt(nbytes || 0), true);
        view.setUint16(eo + 24, 0, true);
      }
      written++;
    }

    // Non-stdin fd events fire immediately; regular files in our VFS never
    // block, and fd 1/2 are always writable.
    let immediate = false;
    for (const s of subs) {
      if (s.tag === 1 && s.fd !== 0) { emit(s, 1, 0, 0); immediate = true; }
      else if (s.tag === 2)          { emit(s, 2, 0, 0); immediate = true; }
    }

    if (stdinSub >= 0) {
      // Stdin fd_read. Pull a line via the blocking callback (worker-side
      // blocks on Atomics.wait; main-thread sync stdin returns immediately).
      // Report the byte count so wasi-libc knows there's data ready.
      const text = ctx.blockingStdin ? ctx.blockingStdin() : "";
      const n = text ? new TextEncoder().encode(text).length : 0;
      ctx.stashStdin && ctx.stashStdin(text);
      emit(subs[stdinSub], 1, 0, n);
      view.setUint32(neventsPtr, written, true);
      return 0;
    }

    if (immediate) {
      view.setUint32(neventsPtr, written, true);
      return 0;
    }

    // Pure clock wait. Sleep for the shortest deadline, then mark every clock
    // subscription as fired.
    if (minSleepMs === Infinity) minSleepMs = 0;
    if (minSleepMs > 0) {
      if (ctx.sleepMs) ctx.sleepMs(minSleepMs);
      else _sleepMs(minSleepMs);
    }
    for (const s of subs) if (s.tag === 0) emit(s, 0, 0, 0);
    view.setUint32(neventsPtr, written, true);
    return 0;
  }

  // ---- Main-thread loader ----

  async function loadXSMain(config) {
    const wasmUrl = config.wasmUrl || DEFAULT_WASM_URL;

    // VFS
    let vfs;
    if (config.fs && typeof config.fs.open === "function") {
      vfs = config.fs;
      if (!vfs.writeFile) vfs.writeFile = function() {};
      if (!vfs.readFile) vfs.readFile = function() { return null; };
      if (!vfs.listFiles) vfs.listFiles = function() { return []; };
      if (!vfs.deleteFile) vfs.deleteFile = function() { return false; };
    } else if (config.persist) {
      vfs = new PersistentVFS(config.persist,
        (config.fs && config.fs.files) ? config.fs.files : null);
      await vfs.ready();
    } else {
      const preload = (config.fs && config.fs.files) ? config.fs.files : null;
      vfs = new VFS(preload);
    }

    const wasiCtx = buildWasi(vfs, config);
    const module = await getModule(wasmUrl);

    let instance, memory;

    function buildImports(wasiObj) {
      const imports = {
        wasi_snapshot_preview1: wasiObj,
        env: { __xs_sleep_ms: _sleepMs },
      };
      if (config.imports) {
        for (const k in config.imports) {
          if (k === "env") {
            for (const ek in config.imports[k]) imports.env[ek] = config.imports[k][ek];
          } else {
            imports[k] = config.imports[k];
          }
        }
      }
      return imports;
    }

    function instantiate(wasiObj) {
      instance = new WebAssembly.Instance(module, buildImports(wasiObj || wasiCtx.wasi));
      memory = instance.exports.memory;
      wasiCtx.setMemory(memory);
    }

    instantiate();

    const persistent = !!config.persistent;

    const xs = {
      async run(code) {
        const lines = [];
        const captureConfig = { ...config };
        captureConfig.stdout = (line) => {
          lines.push(line);
          if (config.stdout) config.stdout(line);
        };
        captureConfig.stderr = (line) => {
          lines.push(line);
          if (config.stderr) config.stderr(line);
        };

        const runVfs = (persistent || config.persist) ? vfs : new VFS();
        runVfs.writeFile("__run__.xs", code);

        const runWasi = buildWasi(runVfs, captureConfig);
        runWasi.setArgs(["xs", "/__run__.xs"]);

        const inst = new WebAssembly.Instance(module, buildImports(runWasi.wasi));
        runWasi.setMemory(inst.exports.memory);
        runWasi.resetBuffers();

        try { inst.exports._start(); }
        catch (e) { if (!(e instanceof XSExit)) throw e; }
        finally { runWasi.flush(); }

        if (!(persistent || config.persist)) runVfs.deleteFile("__run__.xs");
        return lines.join("\n");
      },

      async exec(args) {
        if (!persistent) instantiate();
        wasiCtx.setArgs(args || ["xs"]);
        wasiCtx.resetBuffers();
        try { instance.exports._start(); return 0; }
        catch (e) { if (e instanceof XSExit) return e.code; throw e; }
        finally { wasiCtx.flush(); }
      },

      writeFile(path, content) { vfs.writeFile(path, content); },
      readFile(path) { return vfs.readFile(path); },
      listFiles() { return vfs.listFiles(); },
      deleteFile(path) { return vfs.deleteFile(path); },

      async fetch(url, path, opts) {
        opts = opts || {};
        const resp = await fetch(url, opts);
        if (!resp.ok) throw new Error("fetch " + url + ": " + resp.status);
        const buf = new Uint8Array(await resp.arrayBuffer());
        vfs.writeFile(path, buf);
        return { status: resp.status, size: buf.length, headers: resp.headers };
      },

      async fetchAll(entries) {
        const items = Array.isArray(entries) ? entries
          : Object.keys(entries).map(p => ({ path: p, url: entries[p] }));
        return Promise.all(items.map(e => xs.fetch(e.url, e.path, e.opts)));
      },

      async reset(clearFs) {
        if (clearFs !== false && vfs instanceof VFS && !config.persist) {
          vfs.files.clear();
          vfs.fds.clear();
          vfs.nextFd = 4;
          const preload = (config.fs && config.fs.files) ? config.fs.files : null;
          if (preload) for (const p in preload) vfs.writeFile(p, preload[p]);
        }
        instantiate();
      },

      get memory() { return memory; },
      get instance() { return instance; },
    };

    return xs;
  }

  // ---- Worker-mode loader ----
  //
  // Runs the wasm inside a Web Worker so long-running XS code doesn't freeze
  // the main thread, and wires a SharedArrayBuffer between the worker and
  // the main thread so `stdin` can be async.
  //
  // Requires cross-origin isolation (COOP/COEP headers) for SharedArrayBuffer.
  // Without SAB, worker mode still works but async stdin returns "" (sync
  // stdin callbacks still behave).

  const WORKER_SRC = `
"use strict";

let mod = null;
let vfs = null;
const files = new Map();
const fds  = new Map();
let nextFd = 4;

function norm(p) { while (p.startsWith("/")) p = p.slice(1); return p; }

function buildVFS() {
  return {
    writeFile(path, content) {
      path = norm(path);
      if (typeof content === "string") content = new TextEncoder().encode(content);
      files.set(path, new Uint8Array(content));
    },
    readFile(path) {
      const d = files.get(norm(path));
      return d ? new TextDecoder().decode(d) : null;
    },
    deleteFile(path) { return files.delete(norm(path)); },
    open(path, flags) {
      path = norm(path);
      let d = files.get(path);
      if (!d) {
        if (flags & 1) { d = new Uint8Array(0); files.set(path, d); }
        else return -1;
      }
      const fd = nextFd++;
      fds.set(fd, { path, data: d, pos: 0 });
      return fd;
    },
    read(fd, buf, len) {
      const e = fds.get(fd); if (!e) return 0;
      const n = Math.min(len, e.data.length - e.pos);
      if (n <= 0) return 0;
      buf.set(e.data.subarray(e.pos, e.pos + n));
      e.pos += n;
      return n;
    },
    write(fd, data) {
      const e = fds.get(fd); if (!e) return 0;
      const needed = e.pos + data.length;
      if (needed > e.data.length) {
        const g = new Uint8Array(needed);
        g.set(e.data);
        e.data = g;
        files.set(e.path, e.data);
      }
      e.data.set(data, e.pos);
      e.pos += data.length;
      return data.length;
    },
    seek(fd, off, whence) {
      const e = fds.get(fd); if (!e) return -1;
      if (whence === 0) e.pos = off;
      else if (whence === 1) e.pos += off;
      else if (whence === 2) e.pos = e.data.length + off;
      if (e.pos < 0) e.pos = 0;
      return e.pos;
    },
    close(fd) { return fds.delete(fd); },
    filesize(fd) { const e = fds.get(fd); return e ? e.data.length : 0; },
  };
}

// SharedArrayBuffer-based stdin channel. Layout:
//   [0]: int32 flag (0 = empty, >0 = ready with N bytes, -1 = closed)
//   [4..]: utf-8 bytes
let stdinSAB = null, stdinFlag = null, stdinBytes = null;
// Dedicated buffer for clock waits so sleep doesn't fight the stdin flag.
let sleepSAB = null, sleepFlag = null;

function initSAB() {
  try {
    stdinSAB = new SharedArrayBuffer(4 + 65536);
    stdinFlag = new Int32Array(stdinSAB, 0, 1);
    stdinBytes = new Uint8Array(stdinSAB, 4);
    sleepSAB = new SharedArrayBuffer(4);
    sleepFlag = new Int32Array(sleepSAB, 0, 1);
    return true;
  } catch (e) {
    stdinSAB = null; sleepSAB = null; return false;
  }
}

function blockingStdin() {
  if (!stdinSAB) return "";
  self.postMessage({ cmd: "stdin-req" });
  Atomics.wait(stdinFlag, 0, 0);
  const n = Atomics.load(stdinFlag, 0);
  Atomics.store(stdinFlag, 0, 0);
  if (n <= 0) return "";
  // Copy out of the SAB-backed view first - TextDecoder.decode rejects
  // views over a SharedArrayBuffer in current Chrome / Firefox.
  const copy = new Uint8Array(n);
  copy.set(stdinBytes.subarray(0, n));
  return new TextDecoder().decode(copy);
}

// ---- gfx: windows shown on the page ----
// A window is the file /dev/gfx. Writes are commands, each an op, a
// length and a body (little-endian): 1 open (width, height, scale,
// title), 2 a frame (width, height, RGBA bytes), 3 a title. Reads hand
// back input events, 48 bytes each, from a ring in a SharedArrayBuffer
// the page fills: [0] read index, [1] write index, then the slots.
const GFX_EVENT = 48, GFX_SLOTS = 256;
const gfxWins = new Map();
let gfxNextId = 1;
let gfxShown = false;   // whether there's a page to show windows on

function gfxOpen() {
  const fd = nextFd++;
  let sab = null;
  try { sab = new SharedArrayBuffer(8 + GFX_SLOTS * GFX_EVENT); } catch (e) {}
  gfxWins.set(fd, {
    id: gfxNextId++, pend: new Uint8Array(0), sab,
    idx: sab ? new Int32Array(sab, 0, 2) : null,
    slots: sab ? new Uint8Array(sab, 8) : null,
  });
  return fd;
}

function gfxWrite(fd, bytes) {
  const w = gfxWins.get(fd);
  let b = bytes;
  if (w.pend.length) { b = new Uint8Array(w.pend.length + bytes.length); b.set(w.pend); b.set(bytes, w.pend.length); }
  let at = 0;
  while (b.length - at >= 8) {
    const dv = new DataView(b.buffer, b.byteOffset + at, b.length - at);
    const op = dv.getUint32(0, true), len = dv.getUint32(4, true);
    if (b.length - at < 8 + len) break;
    const body = b.subarray(at + 8, at + 8 + len);
    const bv = new DataView(body.buffer, body.byteOffset, body.byteLength);
    if (op === 1) {
      self.postMessage({ cmd: "gfx-open", gfx: w.id, width: bv.getUint32(0, true),
        height: bv.getUint32(4, true), scale: bv.getUint32(8, true),
        title: new TextDecoder().decode(body.slice(12)), events: w.sab });
    } else if (op === 2) {
      const pixels = new Uint8ClampedArray(body.slice(8));
      self.postMessage({ cmd: "gfx-frame", gfx: w.id, width: bv.getUint32(0, true),
        height: bv.getUint32(4, true), pixels }, [pixels.buffer]);
    } else if (op === 3) {
      self.postMessage({ cmd: "gfx-title", gfx: w.id, title: new TextDecoder().decode(body.slice()) });
    }
    at += 8 + len;
  }
  w.pend = at < b.length ? b.slice(at) : new Uint8Array(0);
}

function gfxRead(fd, out, len) {
  const w = gfxWins.get(fd);
  if (!w.idx) return 0;
  let head = Atomics.load(w.idx, 0);
  const tail = Atomics.load(w.idx, 1);
  let n = 0;
  while (head !== tail && n + GFX_EVENT <= len) {
    const s = (head % GFX_SLOTS) * GFX_EVENT;
    out.set(w.slots.subarray(s, s + GFX_EVENT), n);
    n += GFX_EVENT;
    head = (head + 1) | 0;
  }
  Atomics.store(w.idx, 0, head);
  return n;
}

function gfxClose(fd) {
  const w = gfxWins.get(fd);
  gfxWins.delete(fd);
  self.postMessage({ cmd: "gfx-close", gfx: w.id });
}

// a program that ends with a window still open has it closed, as when a
// native process exits
function gfxCloseAll() { for (const fd of Array.from(gfxWins.keys())) gfxClose(fd); }

class XSExit { constructor(code) { this.code = code; } }

function runWasi(argv, config) {
  let memory = null;
  let stdoutBuf = "", stderrBuf = "", stdinRem = "";

  const m = () => new Uint8Array(memory.buffer);
  const v = () => new DataView(memory.buffer);

  const onStdout = (line) => self.postMessage({ cmd: "stdout", line });
  const onStderr = (line) => self.postMessage({ cmd: "stderr", line });
  function flushLine(buf, cb) {
    let i;
    while ((i = buf.indexOf("\\n")) !== -1) {
      cb(buf.slice(0, i));
      buf = buf.slice(i + 1);
    }
    return buf;
  }

  const wasi = {
    args_sizes_get(cp, sp) {
      v().setUint32(cp, argv.length, true);
      let sz = 0;
      for (const a of argv) sz += new TextEncoder().encode(a).length + 1;
      v().setUint32(sp, sz, true);
      return 0;
    },
    args_get(argvPtr, bufPtr) {
      let off = bufPtr;
      for (let i = 0; i < argv.length; i++) {
        v().setUint32(argvPtr + i * 4, off, true);
        const enc = new TextEncoder().encode(argv[i]);
        m().set(enc, off);
        m()[off + enc.length] = 0;
        off += enc.length + 1;
      }
      return 0;
    },
    environ_sizes_get(cp, sp) { v().setUint32(cp, 0, true); v().setUint32(sp, 0, true); return 0; },
    environ_get() { return 0; },
    fd_write(fd, iovPtr, iovLen, nwrittenPtr) {
      let total = 0;
      for (let i = 0; i < iovLen; i++) {
        const ptr = v().getUint32(iovPtr + i * 8, true);
        const len = v().getUint32(iovPtr + i * 8 + 4, true);
        const bytes = m().slice(ptr, ptr + len);
        if (fd === 1) {
          if (config.binaryStdout && config.stdoutBytes) {
            // Raw byte path: hand the bytes through untouched. Used by
            // --emit wasm so the binary output survives intact.
            config.stdoutBytes(bytes);
          } else {
            stdoutBuf += new TextDecoder().decode(bytes);
            stdoutBuf = flushLine(stdoutBuf, onStdout);
          }
        }
        else if (fd === 2) { stderrBuf += new TextDecoder().decode(bytes); stderrBuf = flushLine(stderrBuf, onStderr); }
        else if (gfxWins.has(fd)) gfxWrite(fd, bytes);
        else vfs.write(fd, bytes);
        total += len;
      }
      v().setUint32(nwrittenPtr, total, true);
      return 0;
    },
    fd_read(fd, iovPtr, iovLen, nreadPtr) {
      let total = 0;
      if (fd === 0) {
        // Pre-stdin flush: surface any partial line so the prompt text shows
        // up before we block. Marked separately so callers can render it on
        // the same line as the upcoming input.
        if (stdoutBuf) { self.postMessage({ cmd: "stdout-partial", text: stdoutBuf }); stdoutBuf = ""; }
        if (stderrBuf) { self.postMessage({ cmd: "stderr-partial", text: stderrBuf }); stderrBuf = ""; }
        let input = stdinRem || blockingStdin();
        if (input && !input.endsWith("\\n")) input += "\\n";
        if (input) {
          const enc = new TextEncoder().encode(input);
          const ptr = v().getUint32(iovPtr, true);
          const len = v().getUint32(iovPtr + 4, true);
          const n = Math.min(enc.length, len);
          m().set(enc.subarray(0, n), ptr);
          total = n;
          stdinRem = n < enc.length ? new TextDecoder().decode(enc.subarray(n)) : "";
        }
        v().setUint32(nreadPtr, total, true);
        return 0;
      }
      for (let i = 0; i < iovLen; i++) {
        const ptr = v().getUint32(iovPtr + i * 8, true);
        const len = v().getUint32(iovPtr + i * 8 + 4, true);
        const buf = m().subarray(ptr, ptr + len);
        const n = gfxWins.has(fd) ? gfxRead(fd, buf, len) : vfs.read(fd, buf, len);
        total += n;
        if (n < len) break;
      }
      v().setUint32(nreadPtr, total, true);
      return 0;
    },
    fd_seek(fd, off, whence, outPtr) {
      if (fd <= 2) return 0;
      const p = vfs.seek(fd, Number(off), whence);
      if (p < 0) return 8;
      v().setBigUint64(outPtr, BigInt(p), true);
      return 0;
    },
    fd_close(fd) {
      if (fd <= 3) return 0;
      if (gfxWins.has(fd)) { gfxClose(fd); return 0; }
      return vfs.close(fd) ? 0 : 8;
    },
    fd_fdstat_get(fd, ptr) {
      v().setUint8(ptr, fd <= 2 ? 2 : 4);
      v().setUint16(ptr + 2, 0, true);
      v().setBigUint64(ptr + 8, 0n, true);
      v().setBigUint64(ptr + 16, 0n, true);
      return 0;
    },
    fd_prestat_get(fd, ptr) {
      if (fd === 3) { v().setUint32(ptr, 0, true); v().setUint32(ptr + 4, 1, true); return 0; }
      return 8;
    },
    fd_prestat_dir_name(fd, p) { if (fd === 3) { m()[p] = 47; return 0; } return 8; },
    path_open(_, __, pp, pl, of, ___, ____, _____, fdOut) {
      const p = new TextDecoder().decode(m().slice(pp, pp + pl));
      const fd = norm(p) !== "dev/gfx" ? vfs.open(p, of) : gfxShown ? gfxOpen() : -1;
      if (fd < 0) return 44;
      v().setUint32(fdOut, fd, true);
      return 0;
    },
    fd_filestat_get(fd, ptr) {
      for (let i = 0; i < 64; i++) v().setUint8(ptr + i, 0);
      if (fd <= 2) v().setUint8(ptr + 16, 2);
      else { v().setUint8(ptr + 16, 4); v().setBigUint64(ptr + 32, BigInt(vfs.filesize(fd)), true); }
      return 0;
    },
    clock_time_get(_, __, tp) { v().setBigUint64(tp, BigInt(Math.round(performance.now() * 1e6)), true); return 0; },
    proc_exit(code) {
      if (stdoutBuf) { onStdout(stdoutBuf); stdoutBuf = ""; }
      if (stderrBuf) { onStderr(stderrBuf); stderrBuf = ""; }
      throw new XSExit(code);
    },
    random_get(ptr, len) { crypto.getRandomValues(m().subarray(ptr, ptr + len)); return 0; },
    path_filestat_get() { return 52; },
    path_unlink_file() { return 52; },
    path_rename() { return 52; },
    path_create_directory() { return 52; },
    path_remove_directory() { return 52; },
    path_readlink() { return 52; },
    fd_readdir() { return 52; },
    poll_oneoff(inPtr, outPtr, nsubs, neventsPtr) {
      let written = 0;
      let minSleepMs = Infinity;
      let stdinSub = -1;
      const subs = [];
      const dv = v(), mb = m();
      for (let i = 0; i < nsubs; i++) {
        const o = inPtr + i * 48;
        const ud = dv.getBigUint64(o, true);
        const tag = mb[o + 8];
        const s = { o, ud, tag };
        if (tag === 0) {
          const ns = dv.getBigUint64(o + 24, true);
          const fl = dv.getUint16(o + 40, true);
          let waitMs;
          if (fl & 1) {
            const now = BigInt(Math.round(performance.now() * 1e6));
            waitMs = Number(ns > now ? (ns - now) : 0n) / 1e6;
          } else {
            waitMs = Number(ns) / 1e6;
          }
          if (waitMs < minSleepMs) minSleepMs = waitMs;
        } else if (tag === 1) {
          const fd = dv.getUint32(o + 16, true);
          s.fd = fd;
          if (fd === 0) stdinSub = i;
        } else if (tag === 2) {
          s.fd = dv.getUint32(o + 16, true);
        }
        subs.push(s);
      }
      function emit(s, type, err, nbytes) {
        const eo = outPtr + written * 32;
        for (let k = 0; k < 32; k++) mb[eo + k] = 0;
        dv.setBigUint64(eo, s.ud, true);
        dv.setUint16(eo + 8, err, true);
        mb[eo + 10] = type;
        if (type === 1 || type === 2) {
          dv.setBigUint64(eo + 16, BigInt(nbytes || 0), true);
          dv.setUint16(eo + 24, 0, true);
        }
        written++;
      }
      let immediate = false;
      for (const s of subs) {
        if (s.tag === 1 && s.fd !== 0) { emit(s, 1, 0, 0); immediate = true; }
        else if (s.tag === 2)          { emit(s, 2, 0, 0); immediate = true; }
      }
      if (stdinSub >= 0) {
        if (stdoutBuf) { self.postMessage({ cmd: "stdout-partial", text: stdoutBuf }); stdoutBuf = ""; }
        if (stderrBuf) { self.postMessage({ cmd: "stderr-partial", text: stderrBuf }); stderrBuf = ""; }
        const text = blockingStdin();
        const withNl = text && !text.endsWith("\\n") ? text + "\\n" : text;
        if (withNl) stdinRem = stdinRem ? stdinRem + withNl : withNl;
        const n = withNl ? new TextEncoder().encode(withNl).length : 0;
        emit(subs[stdinSub], 1, 0, n);
        dv.setUint32(neventsPtr, written, true);
        return 0;
      }
      if (immediate) { dv.setUint32(neventsPtr, written, true); return 0; }
      if (minSleepMs === Infinity) minSleepMs = 0;
      if (minSleepMs > 0) sleepMs(minSleepMs);
      for (const s of subs) if (s.tag === 0) emit(s, 0, 0, 0);
      dv.setUint32(neventsPtr, written, true);
      return 0;
    },
    sched_yield() { return 0; },
  };

  function sleepMs(ms) {
    if (ms <= 0) return;
    if (sleepFlag) Atomics.wait(sleepFlag, 0, 0, ms);
    else { const end = performance.now() + ms; while (performance.now() < end) {} }
  }

  const imports = {
    wasi_snapshot_preview1: wasi,
    env: { __xs_sleep_ms: sleepMs },
  };

  const inst = new WebAssembly.Instance(mod, imports);
  memory = inst.exports.memory;
  try { inst.exports._start(); }
  catch (e) { if (!(e instanceof XSExit)) throw e; }
  finally {
    if (stdoutBuf) onStdout(stdoutBuf);
    if (stderrBuf) onStderr(stderrBuf);
  }
}

self.onmessage = async (ev) => {
  const d = ev.data;
  try {
    if (d.cmd === "init") {
      const hasSAB = initSAB();
      gfxShown = !!d.gfx;
      mod = await WebAssembly.compileStreaming(fetch(d.wasmUrl));
      vfs = buildVFS();
      self.postMessage({ cmd: "ready", sharedBuffer: stdinSAB, hasSAB });
    } else if (d.cmd === "files") {
      // bulk preload: { path: Uint8Array|string }
      for (const [p, c] of Object.entries(d.files)) vfs.writeFile(p, c);
      self.postMessage({ cmd: "files-ok", id: d.id });
    } else if (d.cmd === "run") {
      const code = d.code;
      vfs.writeFile("__run__.xs", code);
      try { runWasi(["xs", "/__run__.xs"], d.config || {}); }
      finally { gfxCloseAll(); }
      vfs.deleteFile("__run__.xs");
      self.postMessage({ cmd: "done", id: d.id });
    } else if (d.cmd === "exec") {
      // Run the xs cli with caller-supplied argv. Captures stdout / stderr
      // and reports them back so the host can pull --emit c / js / wasm /
      // ast output without spawning a fresh runtime.
      //
      // d.binary switches the stdout capture from text-decoded strings to
      // raw byte chunks (Uint8Array), used by --emit wasm so the binary
      // output survives. Stderr stays text in both modes.
      const argv = ["xs", ...(d.argv || [])];
      const binary = !!d.binary;
      let stdoutText = "", stderr = "";
      const stdoutChunks = [];
      const cap = {
        ...(d.config || {}),
        binaryStdout: binary,
        stdoutBytes: binary ? (bytes) => { if (bytes && bytes.length) stdoutChunks.push(new Uint8Array(bytes)); } : undefined,
        stderrPartial: (t) => { stderr += t; },
        stdout: binary ? () => {} : (t) => { stdoutText += t + "\\n"; },
        stderr: (t) => { stderr += t + "\\n"; },
      };
      try { runWasi(argv, cap); }
      catch (e) { stderr += String(e && e.message || e); }
      finally { gfxCloseAll(); }
      let stdoutBytes = null;
      if (binary) {
        let total = 0; for (const c of stdoutChunks) total += c.length;
        stdoutBytes = new Uint8Array(total);
        let off = 0; for (const c of stdoutChunks) { stdoutBytes.set(c, off); off += c.length; }
      }
      const payload = { cmd: "exec-resp", id: d.id, stdout: binary ? "" : stdoutText, stderr };
      if (binary && stdoutBytes) payload.stdoutBytes = stdoutBytes;
      self.postMessage(payload, binary && stdoutBytes ? [stdoutBytes.buffer] : []);
    } else if (d.cmd === "read") {
      self.postMessage({ cmd: "read-resp", id: d.id, data: vfs.readFile(d.path) });
    } else if (d.cmd === "list") {
      self.postMessage({ cmd: "list-resp", id: d.id, data: Array.from(files.keys()) });
    }
  } catch (e) {
    self.postMessage({ cmd: "error", id: d.id, message: String(e && e.stack || e) });
  }
};
`;

  // ---- gfx windows: the page side ----
  // The worker posts gfx-open / gfx-frame / gfx-title / gfx-close; each
  // window becomes a <canvas>. Where it goes is up to the page:
  // config.onGfx({ type: "open" | "title" | "close", canvas, title, ... })
  // is told about it, and without one it goes in config.gfxContainer
  // (or the body). Input on the canvas goes back through the window's
  // shared event ring, in the 48-byte records xs reads.
  const GFX_KIND = { quit: 1, key_down: 2, key_up: 3, mouse_move: 4, mouse_down: 5,
                     mouse_up: 6, wheel: 7, text: 8 };
  const GFX_NAMED_KEYS = {
    Space: "space", Enter: "enter", NumpadEnter: "enter", Escape: "escape", Tab: "tab",
    Backspace: "backspace", Delete: "delete", Insert: "insert", Home: "home", End: "end",
    PageUp: "pageup", PageDown: "pagedown", ArrowLeft: "left", ArrowRight: "right",
    ArrowUp: "up", ArrowDown: "down", ShiftLeft: "shift", ShiftRight: "shift",
    ControlLeft: "ctrl", ControlRight: "ctrl", AltLeft: "alt", AltRight: "alt",
    MetaLeft: "meta", MetaRight: "meta", CapsLock: "capslock",
    Minus: "-", Equal: "=", BracketLeft: "[", BracketRight: "]", Semicolon: ";",
    Quote: "'", Comma: ",", Period: ".", Slash: "/", Backslash: "\\", Backquote: "`",
  };

  // the name xs gives a key, the same on every platform
  function gfxKeyName(code) {
    if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase();
    if (/^Digit[0-9]$/.test(code)) return code.slice(5);
    if (/^Numpad[0-9]$/.test(code)) return code.slice(6);
    if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code.toLowerCase();
    return GFX_NAMED_KEYS[code] || "";
  }

  function makeGfxHost(config) {
    const wins = new Map();

    function push(w, kind, f) {
      if (!w.idx) return;
      const head = Atomics.load(w.idx, 0), tail = Atomics.load(w.idx, 1);
      if (((tail - head) | 0) >= 256) return;   // xs isn't reading: drop it
      const base = (tail % 256) * 48;
      const dv = new DataView(w.slots.buffer, w.slots.byteOffset + base, 48);
      for (let i = 0; i < 48; i++) dv.setUint8(i, 0);
      dv.setInt32(0, GFX_KIND[kind], true);
      dv.setInt32(4, f.button || 0, true);
      dv.setInt32(8, f.x || 0, true);
      dv.setInt32(12, f.y || 0, true);
      dv.setFloat32(16, f.dx || 0, true);
      dv.setFloat32(20, f.dy || 0, true);
      const enc = new TextEncoder();
      if (f.key) w.slots.set(enc.encode(f.key).subarray(0, 15), base + 24);
      if (f.text) w.slots.set(enc.encode(f.text).subarray(0, 7), base + 40);
      Atomics.store(w.idx, 1, (tail + 1) | 0);
    }

    function where(w, ev) {
      const r = w.canvas.getBoundingClientRect();
      return {
        x: Math.floor((ev.clientX - r.left) * w.canvas.width / (r.width || 1)),
        y: Math.floor((ev.clientY - r.top) * w.canvas.height / (r.height || 1)),
      };
    }

    function open(d) {
      const canvas = document.createElement("canvas");
      canvas.width = d.width;
      canvas.height = d.height;
      canvas.style.width = d.width * d.scale + "px";
      canvas.style.height = d.height * d.scale + "px";
      canvas.style.imageRendering = "pixelated";
      canvas.tabIndex = 0;
      canvas.title = d.title;
      canvas.className = "xs-gfx";
      const w = {
        canvas, ctx: canvas.getContext("2d"), frame: null, raf: 0,
        idx: d.events ? new Int32Array(d.events, 0, 2) : null,
        slots: d.events ? new Uint8Array(d.events, 8) : null,
        held: new Set(), listeners: [],
      };
      const on = (target, type, fn, opts) => { target.addEventListener(type, fn, opts); w.listeners.push([target, type, fn, opts]); };
      on(canvas, "keydown", (ev) => {
        const key = gfxKeyName(ev.code);
        if (key && !ev.repeat) { w.held.add(key); push(w, "key_down", { key }); }
        if (ev.key && [...ev.key].length === 1 && !ev.ctrlKey && !ev.metaKey) push(w, "text", { text: ev.key });
        if (key && !ev.ctrlKey && !ev.metaKey) ev.preventDefault();
      });
      on(canvas, "keyup", (ev) => {
        const key = gfxKeyName(ev.code);
        if (key) { w.held.delete(key); push(w, "key_up", { key }); }
      });
      // keys held when focus goes would otherwise stay down
      on(canvas, "blur", () => { for (const key of w.held) push(w, "key_up", { key }); w.held.clear(); });
      on(canvas, "mousemove", (ev) => push(w, "mouse_move", where(w, ev)));
      on(canvas, "mousedown", (ev) => {
        canvas.focus();
        push(w, "mouse_down", { ...where(w, ev), button: [1, 3, 2][ev.button] || 1 });
        ev.preventDefault();
      });
      on(window, "mouseup", (ev) => push(w, "mouse_up", { ...where(w, ev), button: [1, 3, 2][ev.button] || 1 }));
      on(canvas, "wheel", (ev) => { push(w, "wheel", { dx: ev.deltaX / 100, dy: -ev.deltaY / 100 }); ev.preventDefault(); }, { passive: false });
      on(canvas, "contextmenu", (ev) => ev.preventDefault());
      wins.set(d.gfx, w);
      const info = { type: "open", id: d.gfx, canvas, title: d.title, width: d.width, height: d.height, scale: d.scale };
      if (config.onGfx) config.onGfx(info);
      else (config.gfxContainer || document.body).appendChild(canvas);
      canvas.focus();
    }

    function frame(d) {
      const w = wins.get(d.gfx);
      if (!w) return;
      w.frame = d;   // only the newest frame is drawn, once a display refresh
      if (!w.raf) w.raf = requestAnimationFrame(() => {
        w.raf = 0;
        const f = w.frame;
        if (f) w.ctx.putImageData(new ImageData(f.pixels, f.width, f.height), 0, 0);
      });
    }

    function close(d) {
      const w = wins.get(d.gfx);
      if (!w) return;
      wins.delete(d.gfx);
      if (w.raf) cancelAnimationFrame(w.raf);
      for (const [t, type, fn, opts] of w.listeners) t.removeEventListener(type, fn, opts);
      const info = { type: "close", id: d.gfx, canvas: w.canvas };
      if (config.onGfx) config.onGfx(info);
      else w.canvas.remove();
    }

    function handle(d) {
      if (d.cmd === "gfx-open") open(d);
      else if (d.cmd === "gfx-frame") frame(d);
      else if (d.cmd === "gfx-title") {
        const w = wins.get(d.gfx);
        if (w) { w.canvas.title = d.title; if (config.onGfx) config.onGfx({ type: "title", id: d.gfx, canvas: w.canvas, title: d.title }); }
      } else if (d.cmd === "gfx-close") close(d);
      else return false;
      return true;
    }
    // a worker that's stopped can't close its windows: close them here
    handle.closeAll = () => { for (const id of Array.from(wins.keys())) close({ gfx: id }); };
    return handle;
  }

  async function loadXSWorker(config) {
    const wasmUrl = config.wasmUrl || DEFAULT_WASM_URL;
    const blob = new Blob([WORKER_SRC], { type: "application/javascript" });
    const worker = new Worker(URL.createObjectURL(blob));

    let sharedBuffer = null;
    let stdinFlag = null;
    let stdinBytes = null;

    // ready handshake. Reject on a worker-level error so a syntax error
    // inside WORKER_SRC fails fast instead of hanging the host's await.
    await new Promise((resolve, reject) => {
      const onErr = (e) => {
        worker.removeEventListener("error", onErr);
        worker.removeEventListener("message", onMsg);
        reject(new Error("worker error: " + (e && e.message || e)));
      };
      worker.addEventListener("error", onErr);
      const onMsg = (ev) => {
        if (ev.data.cmd === "ready") {
          sharedBuffer = ev.data.sharedBuffer;
          if (sharedBuffer) {
            stdinFlag = new Int32Array(sharedBuffer, 0, 1);
            stdinBytes = new Uint8Array(sharedBuffer, 4);
          } else if (typeof console !== "undefined") {
            console.warn("xs.js: SharedArrayBuffer unavailable; sleep / input / blocking primitives will not work. Ensure cross-origin isolation (COOP/COEP).");
          }
          worker.removeEventListener("message", onMsg);
          resolve();
        } else if (ev.data.cmd === "error") {
          worker.removeEventListener("message", onMsg);
          reject(new Error(ev.data.message));
        }
      };
      worker.addEventListener("message", onMsg);
      // run from inside a worker, as some pages do, there's no page here
      worker.postMessage({ cmd: "init", wasmUrl, gfx: typeof document !== "undefined" });
    });

    let reqId = 0;
    const pending = new Map();

    function onStdinReq() {
      if (!stdinBytes) { Atomics.store(stdinFlag || new Int32Array(1), 0, 0); return; }
      const cb = config.stdin;
      const p = Promise.resolve(cb ? cb() : "");
      p.then((text) => {
        text = String(text || "");
        const enc = new TextEncoder().encode(text);
        const n = Math.min(enc.length, stdinBytes.length);
        stdinBytes.set(enc.subarray(0, n));
        Atomics.store(stdinFlag, 0, n);
        Atomics.notify(stdinFlag, 0, 1);
      }).catch(() => {
        Atomics.store(stdinFlag, 0, -1);
        Atomics.notify(stdinFlag, 0, 1);
      });
    }

    const gfx = makeGfxHost(config);
    worker.addEventListener("message", (ev) => {
      const d = ev.data;
      if (gfx(d)) return;
      if (d.cmd === "stdout") { (config.stdout || (() => {}))(d.line); return; }
      if (d.cmd === "stderr") { (config.stderr || (() => {}))(d.line); return; }
      if (d.cmd === "stdout-partial") {
        if (config.stdoutPartial) config.stdoutPartial(d.text);
        else if (config.stdout) config.stdout(d.text);
        return;
      }
      if (d.cmd === "stderr-partial") {
        if (config.stderrPartial) config.stderrPartial(d.text);
        else if (config.stderr) config.stderr(d.text);
        return;
      }
      if (d.cmd === "stdin-req") { onStdinReq(); return; }
      const entry = pending.get(d.id);
      if (!entry) return;
      if (d.cmd === "error") { pending.delete(d.id); entry.reject(new Error(d.message)); }
      else if (d.cmd === "done") { pending.delete(d.id); entry.resolve(d.result || ""); }
      else if (d.cmd === "read-resp" || d.cmd === "list-resp" || d.cmd === "files-ok") {
        pending.delete(d.id); entry.resolve(d.data);
      }
      else if (d.cmd === "exec-resp") {
        pending.delete(d.id);
        entry.resolve({
          stdout: d.stdout || "",
          stderr: d.stderr || "",
          stdoutBytes: d.stdoutBytes || null,
        });
      }
    });

    function callWorker(msg) {
      const id = ++reqId;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        worker.postMessage({ ...msg, id });
      });
    }

    // Optional IndexedDB persistence (main-thread side; files sync to worker VFS)
    let persistVfs = null;
    if (config.persist) {
      persistVfs = new PersistentVFS(config.persist,
        (config.fs && config.fs.files) ? config.fs.files : null);
      await persistVfs.ready();
      const files = {};
      for (const p of persistVfs.listFiles()) files[p] = persistVfs.files.get(p);
      await callWorker({ cmd: "files", files });
    } else if (config.fs && config.fs.files) {
      await callWorker({ cmd: "files", files: config.fs.files });
    }

    const xs = {
      async run(code) {
        const lines = [];
        const stdoutOrig = config.stdout;
        const stderrOrig = config.stderr;
        config.stdout = (line) => { lines.push(line); if (stdoutOrig) stdoutOrig(line); };
        config.stderr = (line) => { lines.push(line); if (stderrOrig) stderrOrig(line); };
        try {
          await callWorker({ cmd: "run", code });
        } finally {
          config.stdout = stdoutOrig;
          config.stderr = stderrOrig;
        }
        return lines.join("\n");
      },

      async writeFile(path, content) {
        if (persistVfs) persistVfs.writeFile(path, content);
        await callWorker({ cmd: "files", files: { [path]: content } });
      },

      /** Run the xs cli with caller-supplied argv (the leading "xs" is
       * implicit). Resolves to `{ stdout, stderr, stdoutBytes }`. Stdout
       * is normally a string; pass `{ binary: true }` to capture stdout
       * as raw Uint8Array bytes instead (in which case `stdout` is "" and
       * `stdoutBytes` holds the bytes). Stderr is always a string. */
      async exec(argv, opts) {
        return callWorker({ cmd: "exec", argv, binary: !!(opts && opts.binary) });
      },

      async readFile(path) {
        return callWorker({ cmd: "read", path });
      },

      async listFiles() {
        return callWorker({ cmd: "list" });
      },

      async fetch(url, path, opts) {
        opts = opts || {};
        const resp = await fetch(url, opts);
        if (!resp.ok) throw new Error("fetch " + url + ": " + resp.status);
        const buf = new Uint8Array(await resp.arrayBuffer());
        await xs.writeFile(path, buf);
        return { status: resp.status, size: buf.length, headers: resp.headers };
      },

      async fetchAll(entries) {
        const items = Array.isArray(entries) ? entries
          : Object.keys(entries).map(p => ({ path: p, url: entries[p] }));
        return Promise.all(items.map(e => xs.fetch(e.url, e.path, e.opts)));
      },

      terminate() { worker.terminate(); gfx.closeAll(); },

      get _worker() { return worker; },
      get hasAsyncStdin() { return !!stdinBytes; },
    };

    return xs;
  }

  // ---- Public entry ----

  async function loadXS(config) {
    config = config || {};
    if (config.worker) return loadXSWorker(config);
    return loadXSMain(config);
  }

  loadXS.VFS = VFS;
  loadXS.PersistentVFS = PersistentVFS;

  if (typeof window !== "undefined") window.loadXS = loadXS;
  if (typeof globalThis !== "undefined") globalThis.loadXS = loadXS;
})();
