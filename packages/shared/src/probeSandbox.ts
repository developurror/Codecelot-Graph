// Probe sandbox bootstrap: source evaluated inside the vm
// context before any probed code runs. It receives the host
// bridge as its only argument, captures it in closures, and
// installs only vm-realm objects as globals (console, timers,
// Buffer shim, URL, fetch stub, ...). The host deletes the
// bridge global right after bootstrap, so probed code can
// never reach a host-realm function or object: every
// .constructor chain ends at the vm realm's Function, whose
// global has no process, require, or fs.
//
// String.raw keeps the bootstrap's own escapes literal. The
// bootstrap code therefore avoids template literals and
// backticks entirely; it is plain ES2022.

export const PROBE_SANDBOX_BUDGET_BYTES = 64 * 1024 * 1024;

export const PROBE_BOOTSTRAP_SOURCE = String.raw`(function (bridge) {
  'use strict';

  // Intrinsics captured before anything is overridden, so
  // bootstrap internals keep working even if probed code later
  // patches globals or prototypes.
  var OriginalArrayBuffer = ArrayBuffer;
  var OriginalSharedArrayBuffer =
    typeof SharedArrayBuffer === 'function' ? SharedArrayBuffer : null;
  var OriginalUint8Array = Uint8Array;
  var OriginalWebAssembly = WebAssembly;
  var OriginalPromise = Promise;
  var promiseResolve = Promise.resolve;
  var promiseThen = Promise.prototype.then;
  var objectDefineProperty = Object.defineProperty;
  var objectKeys = Object.keys;
  var reflectConstruct = Reflect.construct;
  var reflectApply = Reflect.apply;
  var WeakMapCtor = WeakMap;
  var WeakSetCtor = WeakSet;
  var MapCtor = Map;
  var SetCtor = Set;
  var DateCtor = Date;
  var RegExpCtor = RegExp;

  var probeDone = false;

  // External allocation budget: ArrayBuffer/typed-array/Wasm
  // memory lives outside the worker's old-generation limit, so
  // cumulative bytes are charged here before allocating.
  var BUDGET = 64 * 1024 * 1024;
  var allocated = 0;
  function charge(bytes) {
    var amount = Number(bytes);
    if (amount === Infinity) {
      throw new RangeError(
        'Probe sandbox allocation budget exceeded (' +
        Math.round(BUDGET / 1048576) + ' MB of ArrayBuffer/' +
        'typed-array/Wasm memory); refusing the allocation.');
    }
    if (!isFinite(amount) || amount <= 0) return;
    if (allocated + amount > BUDGET) {
      throw new RangeError(
        'Probe sandbox allocation budget exceeded (' +
        Math.round(BUDGET / 1048576) + ' MB of ArrayBuffer/' +
        'typed-array/Wasm memory); refusing the allocation.');
    }
    allocated += amount;
  }

  // Bridge calls never leak host errors into the realm: a host
  // Error object's constructor is the host Function. Convert
  // to a vm Error carrying only the message string.
  function bridgeError(error) {
    var message = 'probe sandbox bridge error';
    try {
      if (error && typeof error.message === 'string' && error.message) {
        message = error.message;
      } else if (typeof error === 'string' && error) {
        message = error;
      }
    } catch (ignored) {}
    return new Error(message);
  }
  function callBridge(fn, args) {
    try {
      return reflectApply(fn, undefined, args);
    } catch (error) {
      throw bridgeError(error);
    }
  }
  function safeBridge(fn, args) {
    try {
      return reflectApply(fn, undefined, args);
    } catch (ignored) {
      return undefined;
    }
  }

  // --- Encodings (pure vm implementations) -------------------
  function utf8Encode(text) {
    var str = String(text);
    var bytes = [];
    for (var i = 0; i < str.length; i++) {
      var code = str.codePointAt(i);
      if (code > 0xffff) i++;
      if (code < 0x80) bytes.push(code);
      else if (code < 0x800) {
        bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
      } else if (code < 0x10000) {
        bytes.push(0xe0 | (code >> 12),
          0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
      } else {
        bytes.push(0xf0 | (code >> 18),
          0x80 | ((code >> 12) & 0x3f),
          0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
      }
    }
    var encoded = new OriginalUint8Array(bytes.length);
    encoded.set(bytes);
    return encoded;
  }
  function utf8Decode(bytes) {
    var out = '';
    var i = 0;
    while (i < bytes.length) {
      var first = bytes[i];
      var code = 0;
      var extra = 0;
      if (first < 0x80) { code = first; extra = 0; }
      else if ((first & 0xe0) === 0xc0) { code = first & 0x1f; extra = 1; }
      else if ((first & 0xf0) === 0xe0) { code = first & 0x0f; extra = 2; }
      else if ((first & 0xf8) === 0xf0) { code = first & 0x07; extra = 3; }
      else { out += '�'; i++; continue; }
      if (i + extra >= bytes.length + 1 && extra > 0) {
        out += '�';
        break;
      }
      var valid = true;
      for (var j = 1; j <= extra; j++) {
        var next = bytes[i + j];
        if (next === undefined || (next & 0xc0) !== 0x80) {
          valid = false;
          break;
        }
        code = (code << 6) | (next & 0x3f);
      }
      if (!valid) { out += '�'; i++; continue; }
      i += extra + 1;
      out += String.fromCodePoint(code);
    }
    return out;
  }
  var BASE64_CHARS =
    'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  function base64Encode(bytes) {
    var out = '';
    for (var i = 0; i < bytes.length; i += 3) {
      var a = bytes[i];
      var b = i + 1 < bytes.length ? bytes[i + 1] : 0;
      var c = i + 2 < bytes.length ? bytes[i + 2] : 0;
      out += BASE64_CHARS[a >> 2];
      out += BASE64_CHARS[((a & 3) << 4) | (b >> 4)];
      out += i + 1 < bytes.length
        ? BASE64_CHARS[((b & 15) << 2) | (c >> 6)] : '=';
      out += i + 2 < bytes.length ? BASE64_CHARS[c & 63] : '=';
    }
    return out;
  }
  function base64Decode(text) {
    var clean = String(text).replace(/\s+/g, '')
      .replace(/-/g, '+').replace(/_/g, '/');
    var bytes = [];
    var buffer = 0;
    var bits = 0;
    for (var i = 0; i < clean.length; i++) {
      var ch = clean[i];
      if (ch === '=') break;
      var value = BASE64_CHARS.indexOf(ch);
      if (value < 0) throw new Error('Invalid base64 string');
      buffer = (buffer << 6) | value;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        bytes.push((buffer >> bits) & 0xff);
      }
    }
    var encoded = new OriginalUint8Array(bytes.length);
    encoded.set(bytes);
    return encoded;
  }
  function hexEncode(bytes) {
    var out = '';
    for (var i = 0; i < bytes.length; i++) {
      out += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
    }
    return out;
  }
  function hexDecode(text) {
    var clean = String(text).replace(/\s+/g, '');
    if (clean.length % 2) clean = clean.slice(0, -1);
    var bytes = new OriginalUint8Array(clean.length / 2);
    for (var i = 0; i < bytes.length; i++) {
      bytes[i] = parseInt(clean.substr(i * 2, 2), 16) || 0;
    }
    return bytes;
  }
  function latin1Decode(bytes) {
    var out = '';
    for (var i = 0; i < bytes.length; i++) {
      out += String.fromCharCode(bytes[i]);
    }
    return out;
  }
  function latin1Encode(text) {
    var str = String(text);
    var bytes = new OriginalUint8Array(str.length);
    for (var i = 0; i < str.length; i++) {
      bytes[i] = str.charCodeAt(i) & 0xff;
    }
    return bytes;
  }
  function bytesToString(bytes, encoding) {
    var enc = String(encoding || 'utf8').toLowerCase();
    if (enc === 'hex') return hexEncode(bytes);
    if (enc === 'base64' || enc === 'base64url') {
      var encoded = base64Encode(bytes);
      return enc === 'base64url'
        ? encoded.replace(/\+/g, '-').replace(/\//g, '_')
          .replace(/=+$/, '')
        : encoded;
    }
    if (enc === 'latin1' || enc === 'binary' || enc === 'ascii') {
      return latin1Decode(bytes);
    }
    if (enc === 'utf16le' || enc === 'ucs2' || enc === 'ucs-2') {
      var out = '';
      for (var i = 0; i + 1 < bytes.length; i += 2) {
        out += String.fromCharCode(bytes[i] | (bytes[i + 1] << 8));
      }
      return out;
    }
    return utf8Decode(bytes);
  }
  function stringToBytes(text, encoding) {
    var enc = String(encoding || 'utf8').toLowerCase();
    if (enc === 'hex') return hexDecode(text);
    if (enc === 'base64' || enc === 'base64url') {
      return base64Decode(text);
    }
    if (enc === 'latin1' || enc === 'binary' || enc === 'ascii') {
      return latin1Encode(text);
    }
    if (enc === 'utf16le' || enc === 'ucs2' || enc === 'ucs-2') {
      var str = String(text);
      var bytes = new OriginalUint8Array(str.length * 2);
      for (var i = 0; i < str.length; i++) {
        var code = str.charCodeAt(i);
        bytes[i * 2] = code & 0xff;
        bytes[i * 2 + 1] = code >> 8;
      }
      return bytes;
    }
    return utf8Encode(text);
  }

  // --- Capped ArrayBuffer / typed arrays / Wasm memory -------
  // Intrinsic size getters, captured now: probed code can
  // redefine ArrayBuffer.prototype.byteLength (it is
  // configurable), and a patched getter must not shrink what
  // the budget charges for a buffer that really is large.
  var objectGetOwnPropertyDescriptor =
    Object.getOwnPropertyDescriptor;
  function intrinsicGetter(proto, key) {
    var descriptor = objectGetOwnPropertyDescriptor(proto, key);
    return descriptor && descriptor.get ? descriptor.get : null;
  }
  var arrayBufferByteLengthGetter =
    intrinsicGetter(OriginalArrayBuffer.prototype, 'byteLength');
  var sharedBufferByteLengthGetter = OriginalSharedArrayBuffer
    ? intrinsicGetter(
      OriginalSharedArrayBuffer.prototype, 'byteLength')
    : null;
  var typedArrayProto =
    Object.getPrototypeOf(OriginalUint8Array.prototype);
  var typedByteLengthGetter =
    intrinsicGetter(typedArrayProto, 'byteLength');
  var typedLengthGetter = intrinsicGetter(typedArrayProto, 'length');
  var typedBufferGetter = intrinsicGetter(typedArrayProto, 'buffer');
  var typedByteOffsetGetter =
    intrinsicGetter(typedArrayProto, 'byteOffset');
  var OriginalDataView = DataView;
  var dataViewByteLengthGetter =
    intrinsicGetter(OriginalDataView.prototype, 'byteLength');
  var dataViewBufferGetter =
    intrinsicGetter(OriginalDataView.prototype, 'buffer');
  var dataViewByteOffsetGetter =
    intrinsicGetter(OriginalDataView.prototype, 'byteOffset');
  function bufferByteLength(buffer) {
    var getter = OriginalSharedArrayBuffer
      && buffer instanceof OriginalSharedArrayBuffer
      ? sharedBufferByteLengthGetter : arrayBufferByteLengthGetter;
    return getter ? reflectApply(getter, buffer, [])
      : buffer.byteLength;
  }
  function viewByteLength(view) {
    var getter = view instanceof OriginalDataView
      ? dataViewByteLengthGetter : typedByteLengthGetter;
    return getter ? reflectApply(getter, view, []) : view.byteLength;
  }
  function viewLength(view) {
    return typedLengthGetter
      ? reflectApply(typedLengthGetter, view, []) : view.length;
  }
  function viewBuffer(view) {
    var getter = view instanceof OriginalDataView
      ? dataViewBufferGetter : typedBufferGetter;
    return getter ? reflectApply(getter, view, []) : view.buffer;
  }
  function viewByteOffset(view) {
    var getter = view instanceof OriginalDataView
      ? dataViewByteOffsetGetter : typedByteOffsetGetter;
    return getter ? reflectApply(getter, view, []) : view.byteOffset;
  }
  function isBufferValue(value) {
    return value instanceof OriginalArrayBuffer
      || (OriginalSharedArrayBuffer
        && value instanceof OriginalSharedArrayBuffer);
  }

  function cappedBufferConstructor(Original, name) {
    function Capped(length, options) {
      // Coerce once and pass primitives on: a valueOf/getter
      // that answers small for the charge and huge for the
      // original constructor must not flip the allocation.
      // BigInt/symbol lengths pass through so the original
      // throws its own TypeError.
      if (typeof length === 'bigint' || typeof length === 'symbol') {
        return reflectConstruct(Original, [length], Capped);
      }
      var wanted = length === undefined ? 0 : Number(length);
      var maxRaw = options ? options.maxByteLength : undefined;
      if (typeof maxRaw === 'bigint' || typeof maxRaw === 'symbol') {
        return reflectConstruct(
          Original, [wanted, { maxByteLength: maxRaw }], Capped);
      }
      var max = maxRaw !== undefined ? Number(maxRaw) : undefined;
      charge(Math.max(wanted || 0, max || 0));
      return reflectConstruct(Original, [
        wanted,
        max === undefined ? undefined : { maxByteLength: max },
      ], Capped);
    }
    Capped.prototype = Object.create(Original.prototype);
    objectDefineProperty(Capped.prototype, 'constructor',
      { value: Capped, writable: true, configurable: true });
    // The original prototype's constructor must not hand the
    // uncapped constructor back to probed code.
    try {
      objectDefineProperty(Original.prototype, 'constructor',
        { value: Capped, writable: true, configurable: true });
    } catch (ignored) {}
    objectDefineProperty(Capped, 'name', { value: name });
    objectDefineProperty(Capped, Symbol.species,
      { get: function () { return Capped; } });
    if (typeof Original.isView === 'function') {
      Capped.isView = function (value) {
        return Original.isView(value);
      };
    }
    Object.setPrototypeOf(Capped, Function.prototype);
    return Capped;
  }
  var CappedArrayBuffer =
    cappedBufferConstructor(OriginalArrayBuffer, 'ArrayBuffer');
  var CappedSharedArrayBuffer = OriginalSharedArrayBuffer
    ? cappedBufferConstructor(
      OriginalSharedArrayBuffer, 'SharedArrayBuffer')
    : null;

  // transfer()/transferToFixedLength() allocate a fresh buffer
  // of a caller-chosen size: without a cap they walk straight
  // past the constructor budget. Patch both the capped
  // prototype and the original one (typed-array .buffer and
  // other intrinsic buffers carry the original prototype).
  // slice() copies and resize() grows the same way.
  (function patchBufferAllocation() {
    var proto = OriginalArrayBuffer.prototype;
    var patch = function (name, prepare) {
      var original = proto[name];
      if (typeof original !== 'function') return;
      var capped = function () {
        var args = prepare(
          this, Array.prototype.slice.call(arguments));
        return reflectApply(original, this, args);
      };
      try {
        objectDefineProperty(proto, name, {
          value: capped, writable: true, configurable: true,
        });
      } catch (ignored) {}
      try {
        objectDefineProperty(CappedArrayBuffer.prototype, name, {
          value: capped, writable: true, configurable: true,
        });
      } catch (ignored) {}
    };
    var transferPrepare = function (self, args) {
      var wanted = args[0] === undefined
        ? bufferByteLength(self) : Number(args[0]);
      if (wanted > 0) charge(wanted);
      return [wanted];
    };
    patch('transfer', transferPrepare);
    patch('transferToFixedLength', transferPrepare);
    patch('resize', function (self, args) {
      var wanted = args[0] === undefined ? 0 : Number(args[0]);
      var current = bufferByteLength(self);
      if (wanted > current) charge(wanted - current);
      return [wanted];
    });
    patch('slice', function (self, args) {
      var length = bufferByteLength(self);
      var begin = args[0] === undefined ? 0 : Number(args[0]);
      var end = args[1] === undefined ? length : Number(args[1]);
      var from = begin < 0 ? Math.max(0, length + begin) : begin;
      var to = end < 0 ? Math.max(0, length + end) : end;
      charge(Math.max(0, Math.min(to, length) - from));
      return [begin, end];
    });
    if (OriginalSharedArrayBuffer
      && typeof OriginalSharedArrayBuffer.prototype.grow
        === 'function') {
      var originalGrowShared =
        OriginalSharedArrayBuffer.prototype.grow;
      var cappedGrowShared = function (newLength) {
        var wanted = Number(newLength);
        var current = bufferByteLength(this);
        if (wanted > current) charge(wanted - current);
        return reflectApply(originalGrowShared, this, [wanted]);
      };
      try {
        objectDefineProperty(
          OriginalSharedArrayBuffer.prototype, 'grow', {
            value: cappedGrowShared,
            writable: true, configurable: true,
          });
      } catch (ignored) {}
      if (CappedSharedArrayBuffer) {
        try {
          objectDefineProperty(
            CappedSharedArrayBuffer.prototype, 'grow', {
              value: cappedGrowShared,
              writable: true, configurable: true,
            });
        } catch (ignored) {}
      }
    }
  })();

  // Normalize typed-array constructor arguments before any
  // allocation, charging the budget exactly once. The original
  // constructor re-reads length getters, re-coerces valueOf,
  // and walks iterators, so handing it the caller's object
  // lets a flip (small for the estimate, huge for the
  // allocation) walk past the budget. Here every size is read
  // or coerced once, elements are materialized into a plain
  // array whose length cannot change, and the instance is
  // built from a primitive length and filled with set().
  function normalizeTypedArgs(args, bytesPerElement) {
    if (args.length === 0) return { length: 0, charged: 0 };
    var first = args[0];
    if (first === undefined) return { length: 0, charged: 0 };
    if (typeof first === 'bigint' || typeof first === 'symbol') {
      // The original throws its own TypeError; nothing allocates.
      return { passthrough: [first], charged: 0 };
    }
    if (first === null
      || (typeof first !== 'object' && typeof first !== 'function')) {
      var wanted = Number(first);
      var charged = 0;
      if (wanted > 0) {
        charge(wanted * bytesPerElement);
        charged = wanted * bytesPerElement;
      }
      return { length: wanted, charged: charged };
    }
    if (isBufferValue(first)) {
      var offset = args[1] === undefined ? 0 : Number(args[1]);
      var viewCount = args[2] === undefined
        ? undefined : Number(args[2]);
      var viewBytes = viewCount !== undefined
        ? Math.max(0, viewCount) * bytesPerElement
        : Math.max(0, bufferByteLength(first) - Math.max(0, offset));
      charge(viewBytes);
      return {
        view: [first, offset, viewCount], charged: viewBytes,
      };
    }
    if (OriginalArrayBuffer.isView(first)) {
      if (first instanceof OriginalDataView) {
        return { length: 0, charged: 0 };
      }
      var count = viewLength(first);
      charge(count * bytesPerElement);
      var copied = [];
      for (var i = 0; i < count; i++) copied.push(first[i]);
      return { values: copied, charged: count * bytesPerElement };
    }
    var iteratorMethod = first[Symbol.iterator];
    if (typeof iteratorMethod === 'function'
      && !Array.isArray(first)) {
      var iterator = reflectApply(iteratorMethod, first, []);
      var values = [];
      var chargedBytes = 0;
      var chunk = 0;
      try {
        for (;;) {
          var step = iterator.next();
          if (step.done) break;
          values.push(step.value);
          chunk++;
          if (chunk >= 8192) {
            charge(chunk * bytesPerElement);
            chargedBytes += chunk * bytesPerElement;
            chunk = 0;
          }
        }
      } catch (error) {
        try {
          if (iterator.return) iterator.return();
        } catch (ignored) {}
        throw error;
      }
      if (chunk > 0) {
        charge(chunk * bytesPerElement);
        chargedBytes += chunk * bytesPerElement;
      }
      return { values: values, charged: chargedBytes };
    }
    // Array or array-like: length read once, charged before
    // the element copy, indices read into a plain array.
    var rawLength = first.length;
    if (typeof rawLength === 'bigint'
      || typeof rawLength === 'symbol') {
      throw new TypeError(
        'Cannot convert a BigInt or Symbol length to a number');
    }
    var lengthNumber = Number(rawLength);
    var arrayCount = !isFinite(lengthNumber) || lengthNumber <= 0
      ? 0 : Math.min(Math.floor(lengthNumber), 9007199254740991);
    charge(arrayCount * bytesPerElement);
    var elements = [];
    for (var j = 0; j < arrayCount; j++) elements.push(first[j]);
    return {
      values: elements, charged: arrayCount * bytesPerElement,
    };
  }
  function constructTyped(Original, NewTarget, args, bytesPerElement) {
    var normalized = normalizeTypedArgs(args, bytesPerElement);
    var instance;
    if (normalized.passthrough) {
      instance = reflectConstruct(
        Original, normalized.passthrough, NewTarget);
    } else if (normalized.view) {
      instance = reflectConstruct(Original, normalized.view, NewTarget);
    } else if (normalized.values) {
      instance = reflectConstruct(
        Original, [normalized.values.length], NewTarget);
      instance.set(normalized.values);
    } else {
      instance = reflectConstruct(
        Original, [normalized.length], NewTarget);
    }
    // Safety net: anything the normalization under-charged is
    // charged now, measured with the intrinsic getter.
    var actual = viewByteLength(instance);
    if (actual > normalized.charged) {
      charge(actual - normalized.charged);
    }
    return instance;
  }
  function cappedTypedConstructor(Original, name) {
    var bytesPerElement = Original.BYTES_PER_ELEMENT || 1;
    function Capped() {
      return constructTyped(
        Original, Capped,
        Array.prototype.slice.call(arguments), bytesPerElement);
    }
    Capped.prototype = Object.create(Original.prototype);
    objectDefineProperty(Capped.prototype, 'constructor',
      { value: Capped, writable: true, configurable: true });
    try {
      objectDefineProperty(Original.prototype, 'constructor',
        { value: Capped, writable: true, configurable: true });
    } catch (ignored) {}
    objectDefineProperty(Capped, 'name', { value: name });
    objectDefineProperty(Capped, 'BYTES_PER_ELEMENT',
      { value: bytesPerElement });
    // Statics (from/of) and species come from %TypedArray%;
    // the specific original constructor stays unreachable.
    Object.setPrototypeOf(Capped, Object.getPrototypeOf(Original));
    return Capped;
  }
  var TYPED_NAMES = [
    'Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array',
    'Uint16Array', 'Int32Array', 'Uint32Array', 'Float16Array',
    'Float32Array', 'Float64Array', 'BigInt64Array',
    'BigUint64Array',
  ];
  var cappedTyped = {};
  for (var t = 0; t < TYPED_NAMES.length; t++) {
    var typedName = TYPED_NAMES[t];
    if (typeof globalThis[typedName] === 'function') {
      cappedTyped[typedName] =
        cappedTypedConstructor(globalThis[typedName], typedName);
    }
  }
  var CappedUint8Array = cappedTyped.Uint8Array;

  var CappedWasmMemory = null;
  var CappedWasmTable = null;
  var wasmShim = null;
  if (OriginalWebAssembly
    && typeof OriginalWebAssembly.Memory === 'function') {
    var OriginalMemory = OriginalWebAssembly.Memory;
    var TABLE_ELEMENT_BYTES = 16;
    // Snapshot a Memory/Table descriptor: every field is read
    // once and coerced once, and the original constructor
    // receives the plain snapshot. A getter that answers
    // initial=1 for the charge and initial=2000 for the
    // constructor cannot flip the allocation. Reserve the
    // declared maximum when there is one: wasm code can grow
    // memory/table itself (memory.grow inside the module
    // never passes through the JS grow patch), so the maximum
    // is the honest charge. No maximum charges the initial
    // size; JS-side grow is patched below.
    var snapshotWasmDescriptor = function (descriptor, unitBytes) {
      if (!descriptor
        || (typeof descriptor !== 'object'
          && typeof descriptor !== 'function')) {
        return { snapshot: descriptor, reserve: 0 };
      }
      var initialRaw = descriptor.initial;
      var maximumRaw = descriptor.maximum;
      var coerce = function (raw) {
        if (raw === undefined) return undefined;
        if (typeof raw === 'bigint' || typeof raw === 'symbol') {
          return raw; // original throws its own TypeError
        }
        return Number(raw);
      };
      var initial = coerce(initialRaw);
      var maximum = coerce(maximumRaw);
      var reserveUnits = Math.max(
        typeof initial === 'number' ? initial || 0 : 0,
        typeof maximum === 'number'
          ? maximum || 0
          : (typeof initial === 'number' ? initial || 0 : 0));
      return {
        initial: initial,
        maximum: maximum,
        reserve: reserveUnits * unitBytes,
      };
    };
    CappedWasmMemory = function (descriptor) {
      var snapped = snapshotWasmDescriptor(descriptor, 65536);
      charge(snapped.reserve);
      var snapshot = snapped.snapshot !== undefined
        ? snapped.snapshot
        : {
          initial: snapped.initial,
          maximum: snapped.maximum,
          shared: descriptor ? descriptor.shared : undefined,
        };
      return reflectConstruct(
        OriginalMemory, [snapshot], CappedWasmMemory);
    };
    CappedWasmMemory.prototype =
      Object.create(OriginalMemory.prototype);
    objectDefineProperty(CappedWasmMemory.prototype, 'constructor',
      { value: CappedWasmMemory, writable: true, configurable: true });
    try {
      objectDefineProperty(OriginalMemory.prototype, 'constructor',
        { value: CappedWasmMemory, writable: true, configurable: true });
    } catch (ignored) {}
    objectDefineProperty(CappedWasmMemory, 'name', { value: 'Memory' });
    var originalMemoryGrow = OriginalMemory.prototype.grow;
    var cappedMemoryGrow = function (delta) {
      var coerced = Number(delta);
      charge(coerced * 65536);
      return reflectApply(originalMemoryGrow, this, [coerced]);
    };
    objectDefineProperty(CappedWasmMemory.prototype, 'grow', {
      value: cappedMemoryGrow, writable: true, configurable: true,
    });
    // Exported memories (instance.exports.mem) carry the
    // original prototype, so patch it too or their grow is
    // uncapped.
    try {
      objectDefineProperty(OriginalMemory.prototype, 'grow', {
        value: cappedMemoryGrow, writable: true, configurable: true,
      });
    } catch (ignored) {}
    Object.setPrototypeOf(CappedWasmMemory, Function.prototype);

    if (typeof OriginalWebAssembly.Table === 'function') {
      var OriginalTable = OriginalWebAssembly.Table;
      CappedWasmTable = function (descriptor, value) {
        var snapped = snapshotWasmDescriptor(
          descriptor, TABLE_ELEMENT_BYTES);
        charge(snapped.reserve);
        var snapshot = snapped.snapshot !== undefined
          ? snapped.snapshot
          : {
            element: descriptor ? descriptor.element : undefined,
            initial: snapped.initial,
            maximum: snapped.maximum,
          };
        return arguments.length > 1
          ? reflectConstruct(
            OriginalTable, [snapshot, value], CappedWasmTable)
          : reflectConstruct(
            OriginalTable, [snapshot], CappedWasmTable);
      };
      CappedWasmTable.prototype =
        Object.create(OriginalTable.prototype);
      objectDefineProperty(CappedWasmTable.prototype, 'constructor',
        { value: CappedWasmTable, writable: true, configurable: true });
      try {
        objectDefineProperty(OriginalTable.prototype, 'constructor',
          { value: CappedWasmTable, writable: true, configurable: true });
      } catch (ignored) {}
      objectDefineProperty(CappedWasmTable, 'name', { value: 'Table' });
      var originalTableGrow = OriginalTable.prototype.grow;
      var cappedTableGrow = function (delta, value) {
        var coerced = Number(delta);
        charge(coerced * TABLE_ELEMENT_BYTES);
        // Passing an explicit undefined value is invalid for
        // function tables; forward only what was given.
        return arguments.length > 1
          ? reflectApply(originalTableGrow, this, [coerced, value])
          : reflectApply(originalTableGrow, this, [coerced]);
      };
      objectDefineProperty(CappedWasmTable.prototype, 'grow', {
        value: cappedTableGrow, writable: true, configurable: true,
      });
      try {
        objectDefineProperty(OriginalTable.prototype, 'grow', {
          value: cappedTableGrow, writable: true, configurable: true,
        });
      } catch (ignored) {}
      Object.setPrototypeOf(CappedWasmTable, Function.prototype);
    }

    // --- Module-declared memory/table charge -----------------
    // A module can declare (memory 2000) or (table 10000000
    // funcref) and instantiation allocates it without any JS
    // constructor running. Read the table/memory sections (and
    // imported memory/table maxima) out of the binary. The
    // reserve is charged per instance, not per module: one
    // compiled module instantiated ten times allocates its
    // declared memory ten times. Module/compile only check
    // that one instance could ever fit and remember the
    // reserve in a WeakMap keyed by the module object.
    // Malformed bytes are left for the original to reject:
    // they allocate nothing.
    var moduleReserves = new WeakMapCtor();
    var wasmBytesOf = function (input) {
      if (isBufferValue(input)) {
        return new OriginalUint8Array(input);
      }
      if (OriginalArrayBuffer.isView(input)) {
        return new OriginalUint8Array(
          viewBuffer(input), viewByteOffset(input),
          viewByteLength(input));
      }
      return null;
    };
    var wasmModuleReserve = function (input) {
      var bytes = wasmBytesOf(input);
      if (!bytes || bytes.length < 8) return 0;
      if (bytes[0] !== 0 || bytes[1] !== 0x61
        || bytes[2] !== 0x73 || bytes[3] !== 0x6d) return 0;
      var reserve = 0;
      var pos = 8;
      var readVar = function () {
        var result = 0;
        var shift = 0;
        while (pos < bytes.length) {
          var byte = bytes[pos++];
          result += (byte & 0x7f) * Math.pow(2, shift);
          if (!(byte & 0x80)) return result;
          shift += 7;
          if (shift > 63) return Infinity;
        }
        return Infinity;
      };
      var readLimits = function () {
        var flags = readVar();
        var initial = readVar();
        var maximum = (flags & 1) ? readVar() : undefined;
        return { flags: flags, initial: initial, maximum: maximum };
      };
      var readElemType = function () {
        var byte = bytes[pos++];
        // (ref null $t) / (ref $t) carry a heap type after.
        if (byte === 0x63 || byte === 0x64) readVar();
      };
      while (pos < bytes.length) {
        var sectionId = bytes[pos++];
        var sectionSize = readVar();
        var sectionEnd = pos + sectionSize;
        if (!isFinite(sectionEnd) || sectionEnd > bytes.length) {
          return reserve;
        }
        if (sectionId === 4 || sectionId === 5) {
          var count = readVar();
          for (var i = 0; i < count; i++) {
            if (sectionId === 4) readElemType();
            var limits = readLimits();
            var declared = limits.maximum !== undefined
              ? Math.max(limits.initial, limits.maximum)
              : limits.initial;
            reserve += declared * (sectionId === 5
              ? 65536 : TABLE_ELEMENT_BYTES);
          }
        } else if (sectionId === 2) {
          var importCount = readVar();
          for (var j = 0; j < importCount; j++) {
            pos += readVar(); // module name
            pos += readVar(); // import name
            var kind = bytes[pos++];
            if (kind === 0 || kind === 4) {
              if (kind === 4) pos++; // tag attribute
              readVar();
            } else if (kind === 1) {
              readElemType();
              var tableLimits = readLimits();
              if (tableLimits.maximum !== undefined
                && tableLimits.maximum * TABLE_ELEMENT_BYTES
                  > BUDGET) {
                throw new RangeError(
                  'Probe sandbox allocation budget exceeded: ' +
                  'imported WebAssembly table maximum is too ' +
                  'large.');
              }
            } else if (kind === 2) {
              var memoryLimits = readLimits();
              if (memoryLimits.maximum !== undefined
                && memoryLimits.maximum * 65536 > BUDGET) {
                throw new RangeError(
                  'Probe sandbox allocation budget exceeded: ' +
                  'imported WebAssembly memory maximum is too ' +
                  'large.');
              }
            } else if (kind === 3) {
              var valueType = bytes[pos++];
              if (valueType === 0x63 || valueType === 0x64) {
                readVar(); // heap type
              }
              pos++; // mutability
            } else {
              return reserve; // unknown kind: original rejects it
            }
          }
        }
        pos = sectionEnd;
      }
      return reserve;
    };
    var checkModuleReserveFits = function (reserve) {
      if (reserve > BUDGET) {
        throw new RangeError(
          'Probe sandbox allocation budget exceeded (' +
          Math.round(BUDGET / 1048576) + ' MB of ArrayBuffer/' +
          'typed-array/Wasm memory); the module declares more ' +
          'memory than one instance may allocate.');
      }
    };
    var reserveOfModule = function (module) {
      var reserve = moduleReserves.get(module);
      if (reserve === undefined) {
        // A module this sandbox did not compile has no known
        // declared memory; fail closed instead of guessing.
        throw new TypeError(
          'Probe sandbox allocation budget: this WebAssembly ' +
          'module was not created through the sandbox, so its ' +
          'declared memory cannot be charged; compile it with ' +
          'WebAssembly.compile or new WebAssembly.Module first.');
      }
      return reserve;
    };

    var OriginalModule = OriginalWebAssembly.Module;
    var CappedWasmModule = function (bytes, options) {
      var reserve = wasmModuleReserve(bytes);
      checkModuleReserveFits(reserve);
      var instance = reflectConstruct(
        OriginalModule, [bytes, options], CappedWasmModule);
      moduleReserves.set(instance, reserve);
      return instance;
    };
    CappedWasmModule.prototype =
      Object.create(OriginalModule.prototype);
    objectDefineProperty(CappedWasmModule.prototype, 'constructor',
      { value: CappedWasmModule, writable: true, configurable: true });
    try {
      objectDefineProperty(OriginalModule.prototype, 'constructor',
        { value: CappedWasmModule, writable: true, configurable: true });
    } catch (ignored) {}
    objectDefineProperty(CappedWasmModule, 'name', { value: 'Module' });
    ['exports', 'imports'].forEach(function (name) {
      if (typeof OriginalModule[name] === 'function') {
        CappedWasmModule[name] = function () {
          return reflectApply(
            OriginalModule[name], OriginalModule, arguments);
        };
      }
    });
    if (typeof OriginalModule.customSections === 'function') {
      // Each call copies section bytes into fresh ArrayBuffers;
      // charge the copies so repeated calls cannot allocate
      // past the budget.
      CappedWasmModule.customSections = function (module, name) {
        var sections = reflectApply(
          OriginalModule.customSections, OriginalModule,
          [module, name]);
        var total = 0;
        for (var i = 0; i < sections.length; i++) {
          total += bufferByteLength(sections[i]);
        }
        charge(total);
        return sections;
      };
    }
    Object.setPrototypeOf(CappedWasmModule, Function.prototype);

    var OriginalInstance = OriginalWebAssembly.Instance;
    var CappedWasmInstance = function (module, imports) {
      charge(reserveOfModule(module));
      return reflectConstruct(
        OriginalInstance, [module, imports], CappedWasmInstance);
    };
    CappedWasmInstance.prototype =
      Object.create(OriginalInstance.prototype);
    objectDefineProperty(CappedWasmInstance.prototype, 'constructor',
      { value: CappedWasmInstance, writable: true, configurable: true });
    try {
      objectDefineProperty(OriginalInstance.prototype, 'constructor',
        { value: CappedWasmInstance, writable: true, configurable: true });
    } catch (ignored) {}
    objectDefineProperty(CappedWasmInstance, 'name',
      { value: 'Instance' });
    Object.setPrototypeOf(CappedWasmInstance, Function.prototype);

    // Global/Tag descriptors are snapshotted like Memory/Table:
    // fields read once, plain object handed to the original.
    var cappedWasmSimple = function (Original, name, snapshotOf) {
      if (typeof Original !== 'function') return null;
      var Capped = function (descriptor, value) {
        var snapshot = snapshotOf(descriptor);
        return arguments.length > 1
          ? reflectConstruct(Original, [snapshot, value], Capped)
          : reflectConstruct(Original, [snapshot], Capped);
      };
      Capped.prototype = Object.create(Original.prototype);
      objectDefineProperty(Capped.prototype, 'constructor',
        { value: Capped, writable: true, configurable: true });
      try {
        objectDefineProperty(Original.prototype, 'constructor',
          { value: Capped, writable: true, configurable: true });
      } catch (ignored) {}
      objectDefineProperty(Capped, 'name', { value: name });
      Object.setPrototypeOf(Capped, Function.prototype);
      return Capped;
    };
    var CappedWasmGlobal = cappedWasmSimple(
      OriginalWebAssembly.Global, 'Global', function (descriptor) {
        if (!descriptor || typeof descriptor !== 'object') {
          return descriptor;
        }
        return {
          value: descriptor.value,
          mutable: descriptor.mutable,
          shared: descriptor.shared,
        };
      });
    var CappedWasmTag = cappedWasmSimple(
      OriginalWebAssembly.Tag, 'Tag', function (descriptor) {
        if (!descriptor || typeof descriptor !== 'object') {
          return descriptor;
        }
        var parameters = descriptor.parameters;
        return {
          parameters: Array.isArray(parameters)
            ? parameters.slice() : parameters,
        };
      });

    wasmShim = {};
    Object.getOwnPropertyNames(OriginalWebAssembly)
      .forEach(function (key) {
        wasmShim[key] = OriginalWebAssembly[key];
      });
    var lockWasm = function (name, value) {
      objectDefineProperty(wasmShim, name, {
        value: value, writable: false, configurable: false,
      });
    };
    lockWasm('Memory', CappedWasmMemory);
    if (CappedWasmTable) lockWasm('Table', CappedWasmTable);
    lockWasm('Module', CappedWasmModule);
    lockWasm('Instance', CappedWasmInstance);
    if (CappedWasmGlobal) lockWasm('Global', CappedWasmGlobal);
    if (CappedWasmTag) lockWasm('Tag', CappedWasmTag);
    lockWasm('compile', function (bytes, options) {
      var reserve = wasmModuleReserve(bytes);
      checkModuleReserveFits(reserve);
      var pending = OriginalWebAssembly.compile(bytes, options);
      return promiseThen.call(pending, function (module) {
        moduleReserves.set(module, reserve);
        return module;
      });
    });
    lockWasm('instantiate', function (source, imports) {
      if (wasmBytesOf(source)) {
        // Bytes compile and instantiate in one step: charge
        // this instance, and remember the reserve for the
        // module object handed back.
        var reserve = wasmModuleReserve(source);
        charge(reserve);
        var pending = OriginalWebAssembly.instantiate(source, imports);
        return promiseThen.call(pending, function (result) {
          moduleReserves.set(result.module, reserve);
          return result;
        });
      }
      // A compiled module allocates its declared memory again
      // for every instance.
      charge(reserveOfModule(source));
      return OriginalWebAssembly.instantiate(source, imports);
    });
    var streamingRefused = function (name) {
      return function () {
        return (async function () {
          throw new TypeError(
            'WebAssembly.' + name + ' is not available in the ' +
            'probe sandbox (its declared memory cannot be ' +
            'charged against the allocation budget); use ' +
            'WebAssembly.instantiate with bytes instead.');
        })();
      };
    };
    lockWasm('compileStreaming', streamingRefused('compileStreaming'));
    lockWasm('instantiateStreaming',
      streamingRefused('instantiateStreaming'));
  }

  // --- Buffer shim (vm realm, budget-capped) -----------------
  function bufferFromBytes(bytes) {
    var count = viewLength(bytes);
    charge(count);
    var instance = reflectConstruct(
      OriginalUint8Array, [count], BufferShim);
    instance.set(bytes);
    return instance;
  }
  function BufferShim() {
    return constructTyped(
      OriginalUint8Array, BufferShim,
      Array.prototype.slice.call(arguments), 1);
  }
  BufferShim.prototype = Object.create(CappedUint8Array.prototype);
  objectDefineProperty(BufferShim.prototype, 'constructor',
    { value: BufferShim, writable: true, configurable: true });
  objectDefineProperty(BufferShim, 'name', { value: 'Buffer' });
  Object.setPrototypeOf(BufferShim, CappedUint8Array);
  BufferShim.isBuffer = function (value) {
    return value instanceof BufferShim;
  };
  BufferShim.isEncoding = function (encoding) {
    return ['utf8', 'utf-8', 'hex', 'base64', 'base64url',
      'latin1', 'binary', 'ascii', 'utf16le', 'ucs2']
      .indexOf(String(encoding).toLowerCase()) >= 0;
  };
  BufferShim.byteLength = function (value, encoding) {
    if (typeof value === 'string') {
      return stringToBytes(value, encoding).length;
    }
    if (isBufferValue(value)) return bufferByteLength(value);
    if (OriginalArrayBuffer.isView(value)) {
      return viewByteLength(value);
    }
    return 0;
  };
  BufferShim.from = function (value, encodingOrOffset, length) {
    if (typeof value === 'string') {
      return bufferFromBytes(stringToBytes(value, encodingOrOffset));
    }
    if (isBufferValue(value)) {
      // Offset/length coerced once; the view the original
      // builds is the view that was charged.
      var offset = encodingOrOffset === undefined
        ? 0 : Number(encodingOrOffset);
      var count = length === undefined
        ? bufferByteLength(value) - offset : Number(length);
      charge(count);
      return reflectConstruct(OriginalUint8Array,
        [value, offset, count], BufferShim);
    }
    if (OriginalArrayBuffer.isView(value)) {
      return bufferFromBytes(new OriginalUint8Array(
        viewBuffer(value), viewByteOffset(value),
        viewByteLength(value)));
    }
    if (value && typeof value === 'object') {
      var data = value.data;
      if (value.type === 'Buffer' && Array.isArray(data)) {
        return constructTyped(
          OriginalUint8Array, BufferShim, [data], 1);
      }
      // Array-like or iterable: same normalize-and-charge path
      // as the typed-array constructors (length read once).
      // "length" in value, not typeof value.length: reading
      // the getter here and again in normalize would let it
      // flip between the check and the charge.
      if ('length' in value
        || typeof value[Symbol.iterator] === 'function') {
        return constructTyped(
          OriginalUint8Array, BufferShim, [value], 1);
      }
    }
    throw new TypeError(
      'Buffer.from argument is not supported in the probe sandbox');
  };
  BufferShim.alloc = function (size, fill, encoding) {
    var count = Math.max(0, Number(size) || 0);
    charge(count);
    var instance = reflectConstruct(
      OriginalUint8Array, [count], BufferShim);
    if (fill !== undefined && fill !== 0) {
      if (typeof fill === 'string') {
        var fillBytes = stringToBytes(fill, encoding);
        if (fillBytes.length) {
          for (var i = 0; i < count; i++) {
            instance[i] = fillBytes[i % fillBytes.length];
          }
        }
      } else {
        instance.fill(Number(fill) & 0xff);
      }
    }
    return instance;
  };
  BufferShim.allocUnsafe = BufferShim.alloc;
  BufferShim.allocUnsafeSlow = BufferShim.alloc;
  BufferShim.concat = function (list, totalLength) {
    // Snapshot the chunk list and coerce the total once: a
    // length/totalLength flip must not change the copy after
    // the allocation was charged.
    var chunks = [];
    var listLength = list.length;
    for (var i = 0; i < listLength; i++) chunks.push(list[i]);
    var chunkLength = function (chunk) {
      return OriginalArrayBuffer.isView(chunk)
        ? viewLength(chunk) : chunk.length;
    };
    var total = totalLength === undefined
      ? chunks.reduce(function (sum, chunk) {
        return sum + chunkLength(chunk);
      }, 0)
      : Math.max(0, Number(totalLength) || 0);
    var out = BufferShim.alloc(total);
    var at = 0;
    for (var j = 0; j < chunks.length && at < total; j++) {
      var chunk = chunks[j];
      var take = Math.min(chunkLength(chunk), total - at);
      out.set(chunk.subarray(0, take), at);
      at += take;
    }
    return out;
  };
  BufferShim.compare = function (a, b) {
    var length = Math.min(a.length, b.length);
    for (var i = 0; i < length; i++) {
      if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
    }
    return a.length === b.length ? 0 : (a.length < b.length ? -1 : 1);
  };
  BufferShim.poolSize = 8192;
  var bufferProto = BufferShim.prototype;
  bufferProto.toString = function (encoding, start, end) {
    var from = start === undefined ? 0 : Math.max(0, start);
    var to = end === undefined ? this.length
      : Math.min(this.length, end);
    return bytesToString(this.subarray(from, to), encoding);
  };
  bufferProto.write = function (text, offset, length, encoding) {
    var at = 0;
    var enc = encoding;
    var limit = this.length;
    if (typeof offset === 'number') at = offset;
    if (typeof length === 'number') limit = at + length;
    if (typeof offset === 'string') enc = offset;
    if (typeof length === 'string') enc = length;
    var bytes = stringToBytes(text, enc);
    var take = Math.min(bytes.length, this.length - at, limit - at);
    if (take > 0) this.set(bytes.subarray(0, take), at);
    return Math.max(0, take);
  };
  bufferProto.slice = function (start, end) {
    var view = OriginalUint8Array.prototype.subarray.call(
      this, start, end);
    return reflectConstruct(OriginalUint8Array,
      [viewBuffer(view), viewByteOffset(view), viewByteLength(view)],
      BufferShim);
  };
  bufferProto.subarray = bufferProto.slice;
  bufferProto.equals = function (other) {
    return BufferShim.compare(this, other) === 0;
  };
  bufferProto.compare = function (other) {
    return BufferShim.compare(this, other);
  };
  bufferProto.copy = function (target, targetStart, sourceStart,
    sourceEnd) {
    var from = sourceStart || 0;
    var to = sourceEnd === undefined ? this.length : sourceEnd;
    var at = targetStart || 0;
    var chunk = this.subarray(from, to);
    var take = Math.min(chunk.length, target.length - at);
    if (take > 0) target.set(chunk.subarray(0, take), at);
    return Math.max(0, take);
  };
  bufferProto.fill = function (value, start, end) {
    var from = start === undefined ? 0 : start;
    var to = end === undefined ? this.length : end;
    if (typeof value === 'string') {
      var bytes = stringToBytes(value);
      for (var i = from; i < to && bytes.length; i++) {
        this[i] = bytes[(i - from) % bytes.length];
      }
      return this;
    }
    OriginalUint8Array.prototype.fill.call(this, value, from, to);
    return this;
  };
  function bufferIndexOf(buffer, value, byteOffset, last) {
    var needle;
    if (typeof value === 'number') needle = [value & 0xff];
    else if (typeof value === 'string') needle = utf8Encode(value);
    else needle = value;
    if (!needle || needle.length === 0) return -1;
    var startAt = byteOffset || 0;
    if (startAt < 0) startAt = Math.max(0, buffer.length + startAt);
    var matches = function (at) {
      for (var i = 0; i < needle.length; i++) {
        if (buffer[at + i] !== needle[i]) return false;
      }
      return true;
    };
    if (last) {
      for (var at = Math.min(startAt,
        buffer.length - needle.length); at >= 0; at--) {
        if (matches(at)) return at;
      }
      return -1;
    }
    for (var at2 = startAt;
      at2 + needle.length <= buffer.length; at2++) {
      if (matches(at2)) return at2;
    }
    return -1;
  }
  bufferProto.indexOf = function (value, byteOffset) {
    return bufferIndexOf(this, value, byteOffset, false);
  };
  bufferProto.lastIndexOf = function (value, byteOffset) {
    return bufferIndexOf(this, value,
      byteOffset === undefined ? this.length : byteOffset, true);
  };
  bufferProto.includes = function (value, byteOffset) {
    return bufferIndexOf(this, value, byteOffset, false) >= 0;
  };
  bufferProto.toJSON = function () {
    return { type: 'Buffer', data: Array.prototype.slice.call(this) };
  };
  function readUnsigned(buffer, offset, bytes, littleEndian) {
    var value = 0;
    for (var i = 0; i < bytes; i++) {
      var at = littleEndian ? offset + i : offset + bytes - 1 - i;
      value += buffer[at] * Math.pow(256, i);
    }
    return value;
  }
  function writeUnsigned(buffer, value, offset, bytes, littleEndian) {
    var remaining = value;
    for (var i = 0; i < bytes; i++) {
      var at = littleEndian ? offset + i : offset + bytes - 1 - i;
      buffer[at] = remaining & 0xff;
      remaining = Math.floor(remaining / 256);
    }
    return offset + bytes;
  }
  var READERS = [
    ['readUInt8', 1, true, false], ['readInt8', 1, true, true],
    ['readUInt16LE', 2, true, false],
    ['readUInt16BE', 2, false, false],
    ['readInt16LE', 2, true, true],
    ['readInt16BE', 2, false, true],
    ['readUInt32LE', 4, true, false],
    ['readUInt32BE', 4, false, false],
    ['readInt32LE', 4, true, true],
    ['readInt32BE', 4, false, true],
  ];
  READERS.forEach(function (spec) {
    bufferProto[spec[0]] = function (offset) {
      var value = readUnsigned(this, offset || 0, spec[1], spec[2]);
      if (spec[3] && value >= Math.pow(256, spec[1]) / 2) {
        value -= Math.pow(256, spec[1]);
      }
      return value;
    };
  });
  var WRITERS = [
    ['writeUInt8', 1, true], ['writeInt8', 1, true],
    ['writeUInt16LE', 2, true], ['writeUInt16BE', 2, false],
    ['writeInt16LE', 2, true], ['writeInt16BE', 2, false],
    ['writeUInt32LE', 4, true], ['writeUInt32BE', 4, false],
    ['writeInt32LE', 4, true], ['writeInt32BE', 4, false],
  ];
  WRITERS.forEach(function (spec) {
    bufferProto[spec[0]] = function (value, offset) {
      return writeUnsigned(this, value, offset || 0, spec[1], spec[2]);
    };
  });

  // --- TextEncoder / TextDecoder / atob / btoa ---------------
  function TextEncoderShim() {}
  TextEncoderShim.prototype.encoding = 'utf-8';
  TextEncoderShim.prototype.encode = function (text) {
    var bytes = utf8Encode(text === undefined ? '' : text);
    var count = viewLength(bytes);
    charge(count);
    var out = reflectConstruct(
      OriginalUint8Array, [count], CappedUint8Array);
    out.set(bytes);
    return out;
  };
  TextEncoderShim.prototype.encodeInto = function (text, target) {
    var bytes = utf8Encode(text);
    var take = Math.min(viewLength(bytes), viewLength(target));
    target.set(bytes.subarray(0, take));
    return { read: String(text).length, written: take };
  };
  function TextDecoderShim(label) {
    this.encoding = String(label || 'utf-8').toLowerCase();
  }
  TextDecoderShim.prototype.decode = function (input) {
    if (input === undefined) return '';
    var bytes;
    if (OriginalArrayBuffer.isView(input)) {
      bytes = new OriginalUint8Array(
        viewBuffer(input), viewByteOffset(input),
        viewByteLength(input));
    } else if (isBufferValue(input)) {
      bytes = new OriginalUint8Array(input);
    } else {
      bytes = constructTyped(
        OriginalUint8Array, CappedUint8Array, [input], 1);
    }
    if (this.encoding.indexOf('utf-16') === 0
      || this.encoding === 'ucs-2') {
      return bytesToString(bytes, 'utf16le');
    }
    if (this.encoding.indexOf('iso-8859') === 0
      || this.encoding === 'latin1') {
      return latin1Decode(bytes);
    }
    return utf8Decode(bytes);
  };
  function atobShim(text) {
    return latin1Decode(base64Decode(text));
  }
  function btoaShim(text) {
    var str = String(text);
    for (var i = 0; i < str.length; i++) {
      if (str.charCodeAt(i) > 255) {
        throw new Error('btoa input is not Latin-1');
      }
    }
    return base64Encode(latin1Encode(str));
  }

  // --- URLSearchParams / URL / Headers -----------------------
  function URLSearchParamsShim(init) {
    this._pairs = [];
    if (init === undefined || init === null) return;
    if (typeof init === 'string') {
      var text = init.charAt(0) === '?' ? init.slice(1) : init;
      if (!text) return;
      var parts = text.split('&');
      for (var i = 0; i < parts.length; i++) {
        if (!parts[i]) continue;
        var eq = parts[i].indexOf('=');
        var name = eq < 0 ? parts[i] : parts[i].slice(0, eq);
        var value = eq < 0 ? '' : parts[i].slice(eq + 1);
        this._pairs.push([
          decodeURIComponent(name.replace(/\+/g, ' ')),
          decodeURIComponent(value.replace(/\+/g, ' ')),
        ]);
      }
      return;
    }
    if (init instanceof URLSearchParamsShim) {
      this._pairs = init._pairs.map(function (pair) {
        return [pair[0], pair[1]];
      });
      return;
    }
    if (typeof init === 'object'
      && typeof init[Symbol.iterator] === 'function') {
      var iterator = init[Symbol.iterator]();
      var step;
      while (!(step = iterator.next()).done) {
        this._pairs.push([String(step.value[0]), String(step.value[1])]);
      }
      return;
    }
    var keys = objectKeys(init);
    for (var k = 0; k < keys.length; k++) {
      this._pairs.push([keys[k], String(init[keys[k]])]);
    }
  }
  var searchParamsProto = URLSearchParamsShim.prototype;
  searchParamsProto.get = function (name) {
    for (var i = 0; i < this._pairs.length; i++) {
      if (this._pairs[i][0] === name) return this._pairs[i][1];
    }
    return null;
  };
  searchParamsProto.getAll = function (name) {
    return this._pairs.filter(function (pair) {
      return pair[0] === name;
    }).map(function (pair) { return pair[1]; });
  };
  searchParamsProto.has = function (name, value) {
    return this._pairs.some(function (pair) {
      return pair[0] === name
        && (value === undefined || pair[1] === value);
    });
  };
  searchParamsProto.set = function (name, value) {
    var found = false;
    var next = [];
    for (var i = 0; i < this._pairs.length; i++) {
      if (this._pairs[i][0] === name) {
        if (!found) { next.push([name, String(value)]); found = true; }
      } else next.push(this._pairs[i]);
    }
    if (!found) next.push([name, String(value)]);
    this._pairs = next;
  };
  searchParamsProto.append = function (name, value) {
    this._pairs.push([name, String(value)]);
  };
  searchParamsProto.delete = function (name, value) {
    this._pairs = this._pairs.filter(function (pair) {
      return pair[0] !== name
        || (value !== undefined && pair[1] !== value);
    });
  };
  searchParamsProto.toString = function () {
    return this._pairs.map(function (pair) {
      return encodeURIComponent(pair[0]).replace(/%20/g, '+')
        + '=' + encodeURIComponent(pair[1]).replace(/%20/g, '+');
    }).join('&');
  };
  searchParamsProto.entries = function () {
    return this._pairs.map(function (pair) {
      return [pair[0], pair[1]];
    })[Symbol.iterator]();
  };
  searchParamsProto.keys = function () {
    return this._pairs.map(function (pair) {
      return pair[0];
    })[Symbol.iterator]();
  };
  searchParamsProto.values = function () {
    return this._pairs.map(function (pair) {
      return pair[1];
    })[Symbol.iterator]();
  };
  searchParamsProto.forEach = function (callback, thisArg) {
    var self = this;
    this._pairs.forEach(function (pair) {
      callback.call(thisArg, pair[1], pair[0], self);
    });
  };
  searchParamsProto[Symbol.iterator] = searchParamsProto.entries;
  objectDefineProperty(searchParamsProto, 'size', {
    get: function () { return this._pairs.length; },
  });

  function parseUrlParts(url, base) {
    var json = callBridge(bridge.parseUrl,
      [String(url), base === undefined ? '' : String(base)]);
    if (!json) throw new TypeError('Invalid URL: ' + String(url));
    return JSON.parse(json);
  }
  function URLShim(url, base) {
    this._parts = parseUrlParts(url, base);
  }
  var urlFields = ['href', 'protocol', 'username', 'password',
    'host', 'hostname', 'port', 'pathname', 'search', 'hash',
    'origin'];
  urlFields.forEach(function (field) {
    objectDefineProperty(URLShim.prototype, field, {
      get: function () { return this._parts[field]; },
      set: function (value) {
        if (field === 'origin') return;
        var parts = this._parts;
        var next = {
          protocol: parts.protocol, username: parts.username,
          password: parts.password, host: parts.host,
          pathname: parts.pathname, search: parts.search,
          hash: parts.hash,
        };
        next[field] = String(value);
        if (field === 'hostname' || field === 'port') {
          var host = field === 'hostname' ? String(value)
            : parts.hostname;
          var port = field === 'port' ? String(value) : parts.port;
          next.host = port ? host + ':' + port : host;
        }
        var auth = next.username
          ? next.username + (next.password
            ? ':' + next.password : '') + '@' : '';
        var rebuilt = field === 'href' ? String(value)
          : next.protocol + '//' + auth + next.host
            + next.pathname + next.search + next.hash;
        this._parts = parseUrlParts(rebuilt);
      },
      enumerable: true, configurable: true,
    });
  });
  objectDefineProperty(URLShim.prototype, 'searchParams', {
    get: function () {
      return new URLSearchParamsShim(this._parts.search);
    },
  });
  URLShim.prototype.toString = function () { return this._parts.href; };
  URLShim.prototype.toJSON = function () { return this._parts.href; };
  URLShim.createObjectURL = function () {
    throw new TypeError(
      'URL.createObjectURL is not available in the probe sandbox');
  };
  URLShim.revokeObjectURL = function () {};

  function HeadersShim(init) {
    this._pairs = [];
    if (!init) return;
    if (init instanceof HeadersShim) {
      this._pairs = init._pairs.map(function (pair) {
        return [pair[0], pair[1]];
      });
      return;
    }
    if (Array.isArray(init)) {
      for (var i = 0; i < init.length; i++) {
        this.append(init[i][0], init[i][1]);
      }
      return;
    }
    var keys = objectKeys(init);
    for (var k = 0; k < keys.length; k++) {
      this.append(keys[k], init[keys[k]]);
    }
  }
  var headersProto = HeadersShim.prototype;
  headersProto.get = function (name) {
    var lower = String(name).toLowerCase();
    var values = this._pairs.filter(function (pair) {
      return pair[0] === lower;
    }).map(function (pair) { return pair[1]; });
    return values.length ? values.join(', ') : null;
  };
  headersProto.has = function (name) {
    return this.get(name) !== null;
  };
  headersProto.set = function (name, value) {
    this.delete(name);
    this._pairs.push([String(name).toLowerCase(), String(value)]);
  };
  headersProto.append = function (name, value) {
    this._pairs.push([String(name).toLowerCase(), String(value)]);
  };
  headersProto.delete = function (name) {
    var lower = String(name).toLowerCase();
    this._pairs = this._pairs.filter(function (pair) {
      return pair[0] !== lower;
    });
  };
  headersProto.entries = function () {
    return this._pairs.map(function (pair) {
      return [pair[0], pair[1]];
    })[Symbol.iterator]();
  };
  headersProto.keys = function () {
    return this._pairs.map(function (pair) {
      return pair[0];
    })[Symbol.iterator]();
  };
  headersProto.values = function () {
    return this._pairs.map(function (pair) {
      return pair[1];
    })[Symbol.iterator]();
  };
  headersProto.forEach = function (callback, thisArg) {
    var self = this;
    this._pairs.forEach(function (pair) {
      callback.call(thisArg, pair[1], pair[0], self);
    });
  };
  headersProto[Symbol.iterator] = headersProto.entries;

  // --- Event / EventTarget / AbortController -----------------
  function EventShim(type, options) {
    this.type = String(type);
    this.bubbles = !!(options && options.bubbles);
    this.cancelable = !!(options && options.cancelable);
    this.composed = !!(options && options.composed);
    this.target = null;
    this.currentTarget = null;
    this.defaultPrevented = false;
    this.timeStamp = safeBridge(bridge.now, []) || 0;
  }
  EventShim.prototype.preventDefault = function () {
    this.defaultPrevented = true;
  };
  EventShim.prototype.stopPropagation = function () {};
  EventShim.prototype.stopImmediatePropagation = function () {};
  function CustomEventShim(type, options) {
    EventShim.call(this, type, options);
    this.detail = options && options.detail !== undefined
      ? options.detail : null;
  }
  CustomEventShim.prototype = Object.create(EventShim.prototype);
  CustomEventShim.prototype.constructor = CustomEventShim;

  function EventTargetShim() {
    this._listeners = new MapCtor();
  }
  EventTargetShim.prototype.addEventListener = function (
    type, listener, options) {
    if (typeof listener !== 'function'
      && !(listener && typeof listener.handleEvent === 'function')) {
      return;
    }
    var key = String(type);
    var list = this._listeners.get(key) || [];
    var once = !!(options && options.once);
    if (!list.some(function (entry) {
      return entry.listener === listener;
    })) {
      list.push({ listener: listener, once: once });
      this._listeners.set(key, list);
    }
  };
  EventTargetShim.prototype.removeEventListener = function (
    type, listener) {
    var key = String(type);
    var list = this._listeners.get(key) || [];
    this._listeners.set(key, list.filter(function (entry) {
      return entry.listener !== listener;
    }));
  };
  EventTargetShim.prototype.dispatchEvent = function (event) {
    event.target = this;
    event.currentTarget = this;
    var list = (this._listeners.get(String(event.type)) || []).slice();
    for (var i = 0; i < list.length; i++) {
      var entry = list[i];
      if (entry.once) this.removeEventListener(event.type, entry.listener);
      if (typeof entry.listener === 'function') {
        entry.listener.call(this, event);
      } else {
        entry.listener.handleEvent(event);
      }
    }
    var handler = this['on' + event.type];
    if (typeof handler === 'function') handler.call(this, event);
    event.currentTarget = null;
    return !event.defaultPrevented;
  };

  function AbortSignalShim() {
    EventTargetShim.call(this);
    this.aborted = false;
    this.reason = undefined;
    this.onabort = null;
  }
  AbortSignalShim.prototype =
    Object.create(EventTargetShim.prototype);
  AbortSignalShim.prototype.constructor = AbortSignalShim;
  AbortSignalShim.prototype.throwIfAborted = function () {
    if (this.aborted) throw this.reason;
  };
  AbortSignalShim.prototype._abort = function (reason) {
    if (this.aborted) return;
    this.aborted = true;
    this.reason = reason !== undefined ? reason
      : new Error('The operation was aborted');
    if (this.reason && typeof this.reason === 'object'
      && !this.reason.name) {
      try { this.reason.name = 'AbortError'; } catch (ignored) {}
    }
    this.dispatchEvent(new EventShim('abort'));
  };
  AbortSignalShim.abort = function (reason) {
    var signal = new AbortSignalShim();
    signal._abort(reason);
    return signal;
  };
  AbortSignalShim.timeout = function (millis) {
    var signal = new AbortSignalShim();
    setTimeoutShim(function () {
      var error = new Error('The operation timed out');
      error.name = 'TimeoutError';
      signal._abort(error);
    }, millis);
    return signal;
  };
  AbortSignalShim.any = function (signals) {
    var combined = new AbortSignalShim();
    signals.forEach(function (signal) {
      if (signal.aborted) combined._abort(signal.reason);
      else {
        signal.addEventListener('abort', function () {
          combined._abort(signal.reason);
        }, { once: true });
      }
    });
    return combined;
  };
  function AbortControllerShim() {
    this.signal = new AbortSignalShim();
  }
  AbortControllerShim.prototype.abort = function (reason) {
    this.signal._abort(reason);
  };

  // --- structuredClone / value cloning into this realm -------
  function cloneValue(value, seen, structured) {
    if (value === null || value === undefined) return value;
    var kind = typeof value;
    if (kind === 'number' || kind === 'string'
      || kind === 'boolean' || kind === 'bigint') {
      return value;
    }
    if (kind === 'function' || kind === 'symbol') {
      if (structured) {
        throw new Error(
          'structuredClone cannot clone functions or symbols ' +
          'in the probe sandbox');
      }
      return makeStub();
    }
    seen = seen || new WeakMapCtor();
    if (seen.has(value)) return seen.get(value);
    var tag = Object.prototype.toString.call(value);
    if (tag === '[object Date]') {
      var date = new DateCtor(value.getTime());
      seen.set(value, date);
      return date;
    }
    if (tag === '[object RegExp]') {
      var regexp = new RegExpCtor(value.source, value.flags);
      regexp.lastIndex = value.lastIndex;
      seen.set(value, regexp);
      return regexp;
    }
    if (tag === '[object Map]') {
      var map = new MapCtor();
      seen.set(value, map);
      value.forEach(function (entryValue, entryKey) {
        map.set(cloneValue(entryKey, seen, structured),
          cloneValue(entryValue, seen, structured));
      });
      return map;
    }
    if (tag === '[object Set]') {
      var set = new SetCtor();
      seen.set(value, set);
      value.forEach(function (entryValue) {
        set.add(cloneValue(entryValue, seen, structured));
      });
      return set;
    }
    if (tag === '[object ArrayBuffer]'
      || tag === '[object SharedArrayBuffer]') {
      var byteCount = bufferByteLength(value);
      charge(byteCount);
      var buffer = reflectConstruct(OriginalArrayBuffer,
        [byteCount], CappedArrayBuffer);
      new OriginalUint8Array(buffer).set(
        new OriginalUint8Array(value));
      seen.set(value, buffer);
      return buffer;
    }
    if (OriginalArrayBuffer.isView(value)) {
      var viewName = tag.slice(8, -1);
      if (viewName === 'DataView') {
        var viewBytes = viewByteLength(value);
        charge(viewBytes);
        var dataBuffer = cloneValue(
          viewBuffer(value), seen, structured);
        return new OriginalDataView(dataBuffer,
          viewByteOffset(value), viewBytes);
      }
      var Ctor = cappedTyped[viewName] || CappedUint8Array;
      var copy = new Ctor(viewLength(value));
      copy.set(value);
      seen.set(value, copy);
      return copy;
    }
    if (tag === '[object Error]') {
      var error = new Error(
        typeof value.message === 'string' ? value.message : '');
      if (typeof value.name === 'string') error.name = value.name;
      seen.set(value, error);
      return error;
    }
    var out = Array.isArray(value) ? [] : {};
    seen.set(value, out);
    var keys = objectKeys(value);
    for (var i = 0; i < keys.length; i++) {
      var key = keys[i];
      objectDefineProperty(out, key, {
        value: cloneValue(value[key], seen, structured),
        enumerable: true, writable: true, configurable: true,
      });
    }
    return out;
  }
  function structuredCloneShim(value) {
    return cloneValue(value, null, true);
  }

  // --- crypto --------------------------------------------------
  var cryptoShim = {
    randomUUID: function () {
      return callBridge(bridge.randomUUID, []);
    },
    getRandomValues: function (array) {
      if (!OriginalArrayBuffer.isView(array)) {
        throw new TypeError(
          'crypto.getRandomValues needs a typed array');
      }
      var byteCount = viewByteLength(array);
      if (byteCount > 65536) {
        throw new Error(
          'crypto.getRandomValues quota exceeded (65536 bytes)');
      }
      var hex = callBridge(bridge.randomHex, [byteCount]);
      new OriginalUint8Array(
        viewBuffer(array), viewByteOffset(array), byteCount)
        .set(hexDecode(hex));
      return array;
    },
    subtle: {
      digest: function (algorithm, data) {
        var name = typeof algorithm === 'string'
          ? algorithm : (algorithm && algorithm.name) || '';
        var bytes;
        if (OriginalArrayBuffer.isView(data)) {
          bytes = new OriginalUint8Array(
            viewBuffer(data), viewByteOffset(data),
            viewByteLength(data));
        } else if (isBufferValue(data)) {
          bytes = new OriginalUint8Array(data);
        } else {
          return promiseThen.call(
            promiseResolve.call(OriginalPromise), function () {
              throw new TypeError(
                'crypto.subtle.digest needs BufferSource data');
            });
        }
        var hex = hexEncode(bytes);
        var pending;
        try {
          pending = bridge.digestHex(String(name), hex);
        } catch (error) {
          pending = null;
          var failure = bridgeError(error);
          return promiseThen.call(
            promiseResolve.call(OriginalPromise), function () {
              throw failure;
            });
        }
        // Await the host promise inside this realm so probed
        // code only ever holds a vm promise.
        return (async function () {
          var resultHex;
          try {
            resultHex = await pending;
          } catch (error) {
            throw bridgeError(error);
          }
          var resultBytes = hexDecode(resultHex);
          var resultCount = viewLength(resultBytes);
          charge(resultCount);
          var buffer = reflectConstruct(OriginalArrayBuffer,
            [resultCount], CappedArrayBuffer);
          new OriginalUint8Array(buffer).set(resultBytes);
          return buffer;
        })();
      },
    },
  };


  // --- Blob / File / FormData (browser globals, inert) ------
  // Client code under probe builds FormData for uploads; without
  // these it died with "FormData is not defined" before running.
  // Parts are kept as text/bytes in memory only, size-charged.
  function blobPartText(part) {
    if (typeof part === 'string') return part;
    if (part instanceof BlobShim) return part._text;
    if (OriginalArrayBuffer.isView(part)) {
      var bytes = new OriginalUint8Array(
        viewBuffer(part), viewByteOffset(part), viewByteLength(part));
      var text = '';
      for (var i = 0; i < bytes.length; i++) {
        text += String.fromCharCode(bytes[i]);
      }
      return text;
    }
    if (part instanceof OriginalArrayBuffer) {
      return blobPartText(new OriginalUint8Array(part));
    }
    return String(part);
  }
  function BlobShim(parts, options) {
    var text = '';
    var list = parts === undefined || parts === null ? [] : parts;
    for (var i = 0; i < list.length; i++) text += blobPartText(list[i]);
    charge(text.length);
    this._text = text;
    this.size = text.length;
    this.type = options && options.type ? String(options.type) : '';
  }
  BlobShim.prototype.text = function () {
    var text = this._text;
    return Promise.resolve(text);
  };
  BlobShim.prototype.arrayBuffer = function () {
    var buffer = reflectConstruct(OriginalArrayBuffer,
      [this._text.length], CappedArrayBuffer);
    var bytes = new OriginalUint8Array(buffer);
    for (var i = 0; i < this._text.length; i++) {
      bytes[i] = this._text.charCodeAt(i) & 255;
    }
    return Promise.resolve(buffer);
  };
  BlobShim.prototype.slice = function (start, end, type) {
    var from = start === undefined ? 0
      : start < 0 ? Math.max(this.size + start, 0) : start;
    var to = end === undefined ? this.size
      : end < 0 ? Math.max(this.size + end, 0) : end;
    return new BlobShim([this._text.slice(from, to)], { type: type });
  };
  BlobShim.prototype.stream = function () {
    throw new TypeError(
      'Blob.stream is not available in the probe sandbox');
  };

  function FileShim(parts, name, options) {
    BlobShim.call(this, parts, options);
    this.name = String(name);
    this.lastModified = options && options.lastModified
      ? Number(options.lastModified) : 0;
    this.webkitRelativePath = '';
  }
  FileShim.prototype = Object.create(BlobShim.prototype);
  FileShim.prototype.constructor = FileShim;

  function FormDataShim() { this._pairs = []; }
  var formDataProto = FormDataShim.prototype;
  formDataProto.append = function (name, value, filename) {
    var entry = value instanceof BlobShim && filename !== undefined
      ? new FileShim([value], filename, { type: value.type })
      : value instanceof BlobShim && !(value instanceof FileShim)
        ? new FileShim([value], 'blob', { type: value.type })
        : value;
    this._pairs.push([String(name), entry]);
  };
  formDataProto.set = function (name, value, filename) {
    this.delete(name);
    this.append(name, value, filename);
  };
  formDataProto.get = function (name) {
    for (var i = 0; i < this._pairs.length; i++) {
      if (this._pairs[i][0] === String(name)) return this._pairs[i][1];
    }
    return null;
  };
  formDataProto.getAll = function (name) {
    return this._pairs.filter(function (pair) {
      return pair[0] === String(name);
    }).map(function (pair) { return pair[1]; });
  };
  formDataProto.has = function (name) { return this.get(name) !== null; };
  formDataProto.delete = function (name) {
    this._pairs = this._pairs.filter(function (pair) {
      return pair[0] !== String(name);
    });
  };
  formDataProto.entries = function () {
    return this._pairs.map(function (pair) {
      return [pair[0], pair[1]];
    })[Symbol.iterator]();
  };
  formDataProto.keys = function () {
    return this._pairs.map(function (pair) {
      return pair[0];
    })[Symbol.iterator]();
  };
  formDataProto.values = function () {
    return this._pairs.map(function (pair) {
      return pair[1];
    })[Symbol.iterator]();
  };
  formDataProto.forEach = function (callback, thisArg) {
    var self = this;
    this._pairs.forEach(function (pair) {
      callback.call(thisArg, pair[1], pair[0], self);
    });
  };
  formDataProto[Symbol.iterator] = formDataProto.entries;

  // --- fetch stub (network never leaves the sandbox) ----------
  function fetchShim() {
    safeBridge(bridge.noteStubbed, ['fetch']);
    var response = {
      ok: true, status: 200, statusText: 'OK',
      url: '', redirected: false, type: 'basic',
      headers: new HeadersShim(),
      json: function () {
        return promiseResolve.call(OriginalPromise, {});
      },
      text: function () {
        return promiseResolve.call(OriginalPromise, '');
      },
      arrayBuffer: function () {
        return promiseResolve.call(OriginalPromise,
          reflectConstruct(OriginalArrayBuffer, [0],
            CappedArrayBuffer));
      },
      blob: function () {
        return promiseResolve.call(OriginalPromise,
          { size: 0, type: '' });
      },
      clone: function () { return response; },
    };
    return promiseResolve.call(OriginalPromise, response);
  }
  function RequestShim(input, init) {
    this.url = typeof input === 'string' ? input
      : (input && input.url) || '';
    this.method = (init && init.method)
      || (input && input.method) || 'GET';
    this.headers = new HeadersShim(init && init.headers);
    this.body = init && init.body !== undefined ? init.body : null;
  }
  function ResponseShim(body, init) {
    this.body = body === undefined ? null : body;
    this.status = (init && init.status) || 200;
    this.statusText = (init && init.statusText) || 'OK';
    this.ok = this.status >= 200 && this.status < 300;
    this.headers = new HeadersShim(init && init.headers);
  }
  ResponseShim.prototype.text = function () {
    return promiseResolve.call(OriginalPromise,
      this.body === null ? '' : String(this.body));
  };
  ResponseShim.prototype.json = function () {
    var body = this.body;
    return promiseThen.call(
      promiseResolve.call(OriginalPromise), function () {
        return typeof body === 'string' ? JSON.parse(body) : body;
      });
  };
  ResponseShim.json = function (data, init) {
    return new ResponseShim(JSON.stringify(data), init);
  };

  // --- console / timers / process / performance --------------
  var consoleShim = {};
  ['log', 'info', 'warn', 'error', 'debug', 'trace', 'dir',
    'table', 'time', 'timeEnd', 'timeLog', 'count', 'countReset',
    'group', 'groupCollapsed', 'groupEnd', 'assert', 'clear',
    'profile', 'profileEnd'].forEach(function (name) {
    consoleShim[name] = function () {};
  });
  function setTimeoutShim(callback, millis) {
    if (typeof callback !== 'function') {
      throw new TypeError(
        'setTimeout callback must be a function in the probe sandbox');
    }
    if (probeDone) return -1;
    var args = Array.prototype.slice.call(arguments, 2);
    return callBridge(bridge.setTimer,
      [callback, Number(millis) || 0, args, false]);
  }
  function setIntervalShim(callback, millis) {
    if (typeof callback !== 'function') {
      throw new TypeError(
        'setInterval callback must be a function in the probe sandbox');
    }
    if (probeDone) return -1;
    var args = Array.prototype.slice.call(arguments, 2);
    return callBridge(bridge.setTimer,
      [callback, Number(millis) || 0, args, true]);
  }
  function clearTimerShim(id) {
    if (typeof id === 'number' && id >= 0) {
      safeBridge(bridge.clearTimer, [id]);
    }
  }
  function queueMicrotaskShim(callback) {
    if (typeof callback !== 'function') {
      throw new TypeError('queueMicrotask needs a function');
    }
    promiseThen.call(promiseResolve.call(OriginalPromise),
      function () {
        if (!probeDone) callback();
      });
  }
  var performanceShim = {
    now: function () { return safeBridge(bridge.now, []) || 0; },
    timeOrigin: 0,
  };
  var processShim = {
    env: {},
    argv: [],
    platform: typeof bridge.platform === 'string'
      ? bridge.platform : 'linux',
    version: '',
    versions: {},
    cwd: function () { return '/probe-sandbox'; },
    nextTick: function (callback) {
      var args = Array.prototype.slice.call(arguments, 1);
      queueMicrotaskShim(function () {
        callback.apply(undefined, args);
      });
    },
    hrtime: function () {
      var millis = performanceShim.now();
      return [Math.floor(millis / 1000),
        Math.floor((millis % 1000) * 1000000)];
    },
    exit: function (code) {
      throw new Error(
        'process.exit(' + (code || 0) +
        ') is not available in the probe sandbox');
    },
    on: function () { return processShim; },
    once: function () { return processShim; },
    off: function () { return processShim; },
    emitWarning: function () {},
  };
  processShim.hrtime.bigint = function () {
    return BigInt(Math.floor(performanceShim.now() * 1000000));
  };

  // Vue compiler macros: inert shapes so SFC scripts load.
  function definePropsShim() { return {}; }
  function defineEmitsShim() { return function () {}; }
  function defineExposeShim() {}
  function defineOptionsShim() {}
  function defineModelShim() { return { value: undefined }; }
  function withDefaultsShim(props, defaults) {
    return defaults === undefined || defaults === null
      ? {} : defaults;
  }

  function jsxShim(type, props) {
    var children = Array.prototype.slice.call(arguments, 2);
    var outProps = {};
    if (props) {
      var keys = objectKeys(props);
      for (var i = 0; i < keys.length; i++) {
        outProps[keys[i]] = props[keys[i]];
      }
    }
    if (children.length) {
      outProps.children = children.length === 1
        ? children[0] : children;
    }
    return {
      type: typeof type === 'function'
        ? (type.name || 'Component') : type,
      props: outProps,
    };
  }

  // --- Import stubs and module helpers (vm realm) ------------
  function makeStub() {
    var target = function stub() {};
    var stub = new Proxy(target, {
      get: function (_target, prop) {
        if (prop === 'then') return undefined;
        if (prop === Symbol.toPrimitive) {
          return function () { return ''; };
        }
        if (prop === Symbol.iterator) {
          return function () { return [][Symbol.iterator](); };
        }
        if (prop === Symbol.asyncIterator) {
          return function () {
            return [][Symbol.asyncIterator]();
          };
        }
        if (prop === Symbol.toStringTag) return 'Stub';
        return stub;
      },
      apply: function () { return stub; },
      construct: function () { return stub; },
      has: function () { return true; },
    });
    return stub;
  }
  function defineExport(exportsObject, name, getter) {
    var override;
    var hasOverride = false;
    try {
      objectDefineProperty(exportsObject, name, {
        enumerable: true,
        configurable: true,
        get: function () {
          return hasOverride ? override : getter();
        },
        set: function (value) {
          override = value;
          hasOverride = true;
        },
      });
    } catch (ignored) {}
  }
  function lazyBinding(moduleObject, name) {
    if (name in moduleObject
      && moduleObject[name] !== undefined) {
      return moduleObject[name];
    }
    var target = function lazy() {};
    var current = function () { return moduleObject[name]; };
    return new Proxy(target, {
      get: function (_target, prop) {
        var value = current();
        if (value === undefined || value === null) return undefined;
        var member = value[prop];
        return typeof member === 'function'
          ? member.bind(value) : member;
      },
      set: function (_target, prop, value) {
        current()[prop] = value;
        return true;
      },
      has: function (_target, prop) {
        var value = current();
        return value !== null && typeof value === 'object'
          && prop in value;
      },
      ownKeys: function () {
        var value = current();
        return value !== null && typeof value === 'object'
          ? Reflect.ownKeys(value) : [];
      },
      getOwnPropertyDescriptor: function (_target, prop) {
        var value = current();
        if (value === null || typeof value !== 'object') {
          return undefined;
        }
        var descriptor =
          Object.getOwnPropertyDescriptor(value, prop);
        if (!descriptor) return undefined;
        var copy = {};
        objectKeys(descriptor).forEach(function (key) {
          copy[key] = descriptor[key];
        });
        copy.configurable = true;
        return copy;
      },
      apply: function (_target, thisArg, args) {
        var value = current();
        if (typeof value !== 'function') {
          throw new TypeError(
            name + ' is not a function (import cycle?)');
        }
        return reflectApply(value, thisArg, args);
      },
      construct: function (_target, args) {
        var value = current();
        if (typeof value !== 'function') {
          throw new TypeError(
            name + ' is not a constructor (import cycle?)');
        }
        return reflectConstruct(value, args);
      },
    });
  }
  function lazyDefault(moduleObject) {
    if ('default' in moduleObject
      && moduleObject.default !== undefined) {
      return moduleObject.default;
    }
    if (objectKeys(moduleObject).length > 0) return moduleObject;
    return lazyBinding(moduleObject, 'default');
  }
  function makeReact() {
    var react = {
      createElement: jsxShim,
      jsx: jsxShim,
      jsxs: jsxShim,
      Fragment: '__fragment',
      useState: function (init) {
        return [typeof init === 'function' ? init() : init,
          function () {}];
      },
      useMemo: function (fn) { return fn(); },
      useCallback: function (fn) { return fn; },
      useRef: function (value) { return { current: value }; },
      useEffect: function () {},
      useLayoutEffect: function () {},
      useContext: function () { return {}; },
      useReducer: function (_reducer, init) {
        return [init, function () {}];
      },
      useId: function () { return 'probe-id'; },
      useTransition: function () {
        return [false, function (fn) { fn(); }];
      },
      useDeferredValue: function (value) { return value; },
      useSyncExternalStore: function (_subscribe, get) {
        return get();
      },
      memo: function (fn) { return fn; },
      forwardRef: function (fn) { return fn; },
      createContext: function (value) {
        return {
          Provider: '__provider', Consumer: '__consumer',
          _currentValue: value,
        };
      },
      Children: {
        map: function (children, fn) {
          return Array.isArray(children)
            ? children.map(fn) : fn(children);
        },
      },
      createRoot: function () {
        return { render: function () {}, unmount: function () {} };
      },
    };
    var out = {};
    objectKeys(react).forEach(function (key) { out[key] = react[key]; });
    out.default = react;
    return out;
  }
  function flattenHandlers(items, out) {
    for (var i = 0; i < items.length; i++) {
      if (Array.isArray(items[i])) flattenHandlers(items[i], out);
      else if (typeof items[i] === 'function') out.push(items[i]);
    }
    return out;
  }
  function makeRouterRecorder(file) {
    var router = {};
    ['get', 'post', 'put', 'patch', 'delete', 'all']
      .forEach(function (method) {
        router[method] = function (path) {
          var handlers = flattenHandlers(
            Array.prototype.slice.call(arguments, 1), []);
          if (typeof path === 'string') {
            safeBridge(bridge.recordRoute,
              [file, method.toUpperCase(), path, handlers]);
          }
          return router;
        };
      });
    router.route = function (path) {
      var chained = {};
      ['get', 'post', 'put', 'patch', 'delete', 'all']
        .forEach(function (method) {
          chained[method] = function () {
            var args = [path].concat(
              Array.prototype.slice.call(arguments));
            router[method].apply(undefined, args);
            return chained;
          };
        });
      return chained;
    };
    router.use = function () { return router; };
    return router;
  }
  function makeExpress(file) {
    var app = makeRouterRecorder(file);
    var express = function () { return app; };
    objectKeys(app).forEach(function (key) {
      express[key] = app[key];
    });
    express.Router = function () { return makeRouterRecorder(file); };
    var passthrough = function () {
      return function (_req, _res, next) { next(); };
    };
    express.json = passthrough;
    express.urlencoded = passthrough;
    express.static = passthrough;
    express.default = express;
    return express;
  }

  // --- Instrumentation wrapper (vm function, bridge in closure)
  var wrappedFunctions = new WeakSetCtor();
  function wrapInstrument(nodeId, fn) {
    if (wrappedFunctions.has(fn)) return fn;
    var wrapped = function () {
      var token = safeBridge(bridge.instrumentStart, [nodeId]);
      var value;
      try {
        value = reflectApply(fn, this, arguments);
      } catch (error) {
        safeBridge(bridge.instrumentError, [nodeId, token, error]);
        throw error;
      }
      if (value && typeof value.then === 'function') {
        return promiseThen.call(
          promiseResolve.call(OriginalPromise, value),
          function (resolved) {
            safeBridge(bridge.instrumentOk,
              [nodeId, token, resolved]);
            return resolved;
          },
          function (error) {
            safeBridge(bridge.instrumentError,
              [nodeId, token, error]);
            throw error;
          });
      }
      safeBridge(bridge.instrumentOk, [nodeId, token, value]);
      return value;
    };
    wrappedFunctions.add(wrapped);
    try {
      objectDefineProperty(wrapped, 'name', { value: fn.name });
      objectDefineProperty(wrapped, 'length', { value: fn.length });
    } catch (ignored) {}
    return wrapped;
  }

  // --- Pending invocation: host runs a vm script calling the
  // one-shot global below, so synchronous loops hit the vm
  // script timeout without exposing any host function.
  var pendingCall = null;
  function invokePending() {
    var call = pendingCall;
    pendingCall = null;
    if (!call) {
      throw new Error('probe sandbox: no pending call');
    }
    return reflectApply(call.fn, call.thisArg, call.args);
  }

  // Observe a vm promise/thenable from the host without host
  // resolving functions ever reaching probed code: assimilation
  // happens with captured vm Promise intrinsics.
  function observePromise(value, onOk, onError) {
    var promise = promiseResolve.call(OriginalPromise, value);
    promiseThen.call(promise,
      function (resolved) { onOk(resolved); },
      function (error) { onError(error); });
  }

  // --- Route probe context (mock req/res in this realm) ------
  function makeRouteContext(method, path, params, query, body,
    headers) {
    var captured = {
      status: 200, body: undefined, ended: false, headers: {},
    };
    var req = {
      method: method, path: path, url: path, originalUrl: path,
      params: params, query: query, body: body,
      headers: headers, cookies: {}, session: {},
      get: function (name) {
        return headers[String(name).toLowerCase()];
      },
      header: function (name) {
        return headers[String(name).toLowerCase()];
      },
    };
    var res = {};
    var chainable = function (fn) {
      return function () {
        fn.apply(undefined, arguments);
        return res;
      };
    };
    res.status = chainable(function (code) {
      captured.status = typeof code === 'number' ? code : 200;
    });
    res.json = chainable(function (value) {
      captured.body = value;
      captured.ended = true;
    });
    res.send = res.json;
    res.end = chainable(function (value) {
      if (value !== undefined) captured.body = value;
      captured.ended = true;
    });
    res.redirect = chainable(function () {
      var args = arguments;
      captured.status = typeof args[0] === 'number' ? args[0] : 302;
      captured.body = { redirect: args[args.length - 1] };
      captured.ended = true;
    });
    res.set = chainable(function (name, value) {
      captured.headers[String(name)] = value;
    });
    res.setHeader = res.set;
    res.cookie = chainable(function () {});
    res.clearCookie = chainable(function () {});
    return { req: req, res: res, captured: captured };
  }
  function runRouteChain(handlers, req, res, captured) {
    var index = 0;
    var step = function () {
      if (captured.ended || index >= handlers.length) {
        return promiseResolve.call(OriginalPromise, undefined);
      }
      var handler = handlers[index++];
      var nextCalled = false;
      var nextError;
      var next = function (error) {
        nextCalled = true;
        if (error) nextError = error;
      };
      return promiseThen.call(
        promiseResolve.call(OriginalPromise,
          handler(req, res, next)),
        function () {
          if (nextError) throw nextError;
          if (!nextCalled && !captured.ended) return undefined;
          return step();
        });
    };
    return step();
  }

  // --- Install globals (vm-realm objects only) ---------------
  function install(name, value, locked) {
    objectDefineProperty(globalThis, name, {
      value: value,
      writable: !locked,
      enumerable: false,
      configurable: !locked,
    });
  }
  install('console', consoleShim);
  install('setTimeout', setTimeoutShim);
  install('clearTimeout', clearTimerShim);
  install('setInterval', setIntervalShim);
  install('clearInterval', clearTimerShim);
  install('queueMicrotask', queueMicrotaskShim);
  install('Buffer', BufferShim, true);
  install('URL', URLShim);
  install('URLSearchParams', URLSearchParamsShim);
  install('TextEncoder', TextEncoderShim);
  install('TextDecoder', TextDecoderShim);
  install('AbortController', AbortControllerShim);
  install('AbortSignal', AbortSignalShim);
  install('EventTarget', EventTargetShim);
  install('Event', EventShim);
  install('CustomEvent', CustomEventShim);
  install('Headers', HeadersShim);
  install('Blob', BlobShim);
  install('File', FileShim);
  install('FormData', FormDataShim);
  install('Request', RequestShim);
  install('Response', ResponseShim);
  install('structuredClone', structuredCloneShim);
  install('atob', atobShim);
  install('btoa', btoaShim);
  install('crypto', cryptoShim);
  install('fetch', fetchShim);
  install('performance', performanceShim);
  install('process', processShim);
  install('defineProps', definePropsShim);
  install('defineEmits', defineEmitsShim);
  install('defineExpose', defineExposeShim);
  install('defineOptions', defineOptionsShim);
  install('defineModel', defineModelShim);
  install('withDefaults', withDefaultsShim);
  install('ArrayBuffer', CappedArrayBuffer, true);
  if (CappedSharedArrayBuffer) {
    install('SharedArrayBuffer', CappedSharedArrayBuffer, true);
  }
  objectKeys(cappedTyped).forEach(function (name) {
    install(name, cappedTyped[name], true);
  });
  if (wasmShim) {
    install('WebAssembly', wasmShim, true);
  }
  objectDefineProperty(globalThis, '__codecelotInvoke', {
    value: invokePending,
    writable: false, enumerable: false, configurable: false,
  });

  // Host-only API. Probed code never receives this object; the
  // host holds it and passes only vm values through it.
  return {
    makeObject: function () { return {}; },
    makeArray: function (items) {
      var out = [];
      for (var i = 0; i < items.length; i++) out.push(items[i]);
      return out;
    },
    makeModule: function () { return { exports: {} }; },
    cloneValue: function (value) {
      return cloneValue(value, null, false);
    },
    wrapInstrument: wrapInstrument,
    makeStub: makeStub,
    makeReact: makeReact,
    makeExpress: makeExpress,
    makeGetter: function (holder, name) {
      return function () { return holder[name]; };
    },
    makeConstant: function (value) {
      return function () { return value; };
    },
    makeRouteContext: makeRouteContext,
    runRouteChain: runRouteChain,
    setPending: function (fn, thisArg, args) {
      pendingCall = { fn: fn, thisArg: thisArg, args: args };
    },
    observePromise: observePromise,
    markDone: function () { probeDone = true; },
    makeModuleArgs: function (exportsObject, moduleObject, fromPath) {
      var requireFn = function (source) {
        return callBridge(bridge.requireFrom,
          [String(source), fromPath]);
      };
      var requireWithFrom = function (source, from) {
        return callBridge(bridge.requireFrom,
          [String(source), String(from)]);
      };
      var dynamicImport = function (source) {
        var pending;
        try {
          pending = bridge.dynamicImport(String(source), fromPath);
        } catch (error) {
          throw bridgeError(error);
        }
        return (async function () {
          try {
            return await pending;
          } catch (error) {
            throw bridgeError(error);
          }
        })();
      };
      var register = function (name, value) {
        return callBridge(bridge.register,
          [fromPath, String(name), value]);
      };
      return [exportsObject, exportsObject, moduleObject,
        requireWithFrom, requireFn, dynamicImport, register,
        lazyBinding, lazyDefault, defineExport, jsxShim];
    },
  };
})`;
