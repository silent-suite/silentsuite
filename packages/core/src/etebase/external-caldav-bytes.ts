const MAX_DEPTH = 8;
const MAX_ENTRIES = 16;

export type WireMap = Record<string, unknown>;

/** Throws a fixed message so rejected records need not expose their contents. */
export function requireWire(condition: unknown): asserts condition {
  if (!condition) throw new Error('Invalid external calendar wire data');
}

export function utf8(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

/** Metadata accepts only string-keyed maps, strings, integers, booleans and nil. */
export function readMessagePack(bytes: Uint8Array): unknown {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;

  function take(size: number): number {
    requireWire(size <= bytes.length - offset);
    const start = offset;
    offset += size;
    return start;
  }

  function string(size: number): string {
    const start = take(size);
    return utf8(bytes.subarray(start, offset));
  }

  function map(count: number, depth: number): WireMap {
    requireWire(count <= MAX_ENTRIES);
    const result: WireMap = Object.create(null);
    for (let i = 0; i < count; i++) {
      const key = value(depth + 1);
      requireWire(typeof key === 'string' && !Object.hasOwn(result, key));
      result[key] = value(depth + 1);
    }
    return result;
  }

  function value(depth: number): unknown {
    requireWire(depth <= MAX_DEPTH);
    const tag = view.getUint8(take(1));
    if (tag <= 0x7f) return tag;
    if (tag >= 0xe0) return tag - 256;
    if ((tag & 0xe0) === 0xa0) return string(tag & 0x1f);
    if ((tag & 0xf0) === 0x80) return map(tag & 0x0f, depth);
    switch (tag) {
      case 0xc0: return null;
      case 0xc2: return false;
      case 0xc3: return true;
      case 0xcc: return view.getUint8(take(1));
      case 0xcd: return view.getUint16(take(2));
      case 0xce: return view.getUint32(take(4));
      case 0xcf: return Number(view.getBigUint64(take(8)));
      case 0xd0: return view.getInt8(take(1));
      case 0xd1: return view.getInt16(take(2));
      case 0xd2: return view.getInt32(take(4));
      case 0xd3: return Number(view.getBigInt64(take(8)));
      case 0xd9: return string(view.getUint8(take(1)));
      case 0xda: return string(view.getUint16(take(2)));
      case 0xdb: return string(view.getUint32(take(4)));
      case 0xde: return map(view.getUint16(take(2)), depth);
      case 0xdf: return map(view.getUint32(take(4)), depth);
      default: requireWire(false);
    }
  }

  const result = value(0);
  requireWire(offset === bytes.length);
  return result;
}

/** Tokenize the bounded integer-only JSON schema before any object can lose duplicate keys. */
export function readJson(bytes: Uint8Array): unknown {
  const source = utf8(bytes);
  const whitespace = /[ \t\r\n]*/y;
  const token = /[{}\[\],:]|true|false|null|-?(?:0|[1-9][0-9]*)/y;
  let offset = 0;
  let current = '';

  function advance() {
    whitespace.lastIndex = offset;
    whitespace.exec(source);
    offset = whitespace.lastIndex;
    current = '';
    if (source[offset] === '"') {
      const start = offset++;
      while (offset < source.length) {
        const char = source[offset++];
        if (char === '"') {
          current = source.slice(start, offset);
          return;
        }
        if (char === '\\') offset++;
      }
      requireWire(false);
    }

    token.lastIndex = offset;
    const match = token.exec(source);
    current = match?.[0] ?? '';
    if (match) offset = token.lastIndex;
  }

  function consume(expected: string) {
    requireWire(current === expected);
    advance();
  }

  function readString(): string {
    requireWire(current.startsWith('"'));
    const result: string = JSON.parse(current);
    requireWire(!/[\uD800-\uDFFF]/u.test(result));
    advance();
    return result;
  }

  function value(depth: number): unknown {
    requireWire(depth <= MAX_DEPTH);
    if (current === '{') {
      advance();
      const result: WireMap = Object.create(null);
      if (currentToken() !== '}') {
        for (let count = 0; ; count++) {
          requireWire(count < MAX_ENTRIES);
          const key = readString();
          requireWire(!Object.hasOwn(result, key));
          consume(':');
          result[key] = value(depth + 1);
          if (currentToken() !== ',') break;
          advance();
        }
      }
      consume('}');
      return result;
    }
    if (current === '[') {
      advance();
      const result: unknown[] = [];
      if (currentToken() !== ']') {
        do {
          requireWire(result.length < MAX_ENTRIES);
          result.push(value(depth + 1));
          if (currentToken() !== ',') break;
          advance();
        } while (true);
      }
      consume(']');
      return result;
    }
    if (current.startsWith('"')) return readString();

    const primitive = current;
    requireWire(/^(?:null|true|false|-?[0-9]+)$/.test(primitive));
    advance();
    const result: unknown = JSON.parse(primitive);
    requireWire(typeof result !== 'number' || Number.isSafeInteger(result));
    return result;
  }

  function currentToken(): string {
    return current;
  }

  advance();
  const result = value(0);
  requireWire(current === '' && offset === source.length);
  return result;
}
