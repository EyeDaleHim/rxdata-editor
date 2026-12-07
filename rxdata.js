// rxdata.js - reading/writing RPG Maker .rxdata files (Ruby Marshal streams).
//
// Format background (reverse-engineered from real RGSS1 files):
//  * A .rxdata file is one or more concatenated Ruby Marshal 4.8 streams,
//    each starting with the bytes 0x04 0x08. Data files (System.rxdata,
//    Items.rxdata, ...) hold a SINGLE stream whose top-level value is
//    usually an Array; save files hold MANY streams dumped back-to-back
//    (one per top-level game object) with no separators or length prefixes.
//  * Because there is no framing, section boundaries can NOT be found by
//    scanning for 0x04 0x08: that byte pair also occurs inside string
//    contents and multi-byte integers, which truncates/corrupts sections.
//    The only reliable way is to actually parse a value and see how many
//    bytes it consumed. @hyrious/marshal's loadAll() does the sequential
//    parsing (it resets its symbol/object tables per stream, matching
//    Ruby's Marshal.dump semantics); findSections() below recovers the
//    byte ranges by binary-searching the smallest prefix that parses.
//  * Strings from RGSS1-era Ruby (1.8) have no :encoding ivar, so the
//    marshal library returns them as Uint8Array. Strings tagged with an
//    encoding the JS TextDecoder does not know (e.g. "CP850", "IBM437" in
//    real files) make the library's default loader throw and lose the
//    whole file. Loading with { string: 'binary' } keeps every string as
//    raw bytes (byte-faithful for re-writing) and never throws on
//    encodings; bytesToDisplayString() handles decoding for the UI only.

const { load, loadAll, dump, dumpAll } = require('@hyrious/marshal');

const LOAD_OPTIONS = { string: 'binary' };
const MARSHAL_HEADER_0 = 0x04;
const MARSHAL_HEADER_1 = 0x08;

function toUint8Array(data) {
    if (data instanceof Uint8Array) return data;
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    if (typeof data === 'string') {
        const bytes = new Uint8Array(data.length);
        for (let i = 0; i < data.length; i++) bytes[i] = data.charCodeAt(i) & 0xff;
        return bytes;
    }
    if (Array.isArray(data)) return Uint8Array.from(data);
    throw new TypeError(`parseRxdata: unsupported input type ${typeof data}`);
}

function canLoadSlice(bytes, start, end) {
    try {
        load(bytes.subarray(start, end), LOAD_OPTIONS);
        return true;
    } catch (e) {
        return false;
    }
}

// Smallest end offset (exclusive) at which bytes[start..end) is one complete
// Marshal value, or -1. Marshal is a prefix code measured against counted
// containers/length-prefixed tokens: every proper prefix of a valid value
// fails to parse ("marshal data too short") and every longer slice succeeds
// (trailing bytes are ignored by load), so the success predicate is
// monotonic and binary search finds the exact boundary.
function findValueEnd(bytes, start) {
    if (bytes.length - start < 3) return -1;
    let lo = start + 3;
    let hi = bytes.length;
    let ans = -1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (canLoadSlice(bytes, start, mid)) {
            ans = mid;
            hi = mid - 1;
        } else {
            lo = mid + 1;
        }
    }
    return ans;
}

function findSections(bytes) {
    const sections = [];
    let start = 0;
    while (start < bytes.length) {
        const end = findValueEnd(bytes, start);
        if (end === -1) return null;
        sections.push({ start, end });
        start = end;
    }
    return sections;
}

/**
 * Parse a whole .rxdata file.
 * @returns {{ values: any[], sections: {start:number,end:number}[]|null }}
 *   values[i] is the i-th top-level Marshal value (raw, strings as
 *   Uint8Array); sections (when non-null) gives each value's byte range
 *   in the original file, tiling it exactly.
 */
function parseRxdata(data) {
    const bytes = toUint8Array(data);
    if (bytes.length === 0) {
        throw new Error('File is empty (0 bytes) - not a Ruby Marshal (.rxdata) file');
    }
    if (bytes.length < 2 || bytes[0] !== MARSHAL_HEADER_0 || bytes[1] !== MARSHAL_HEADER_1) {
        throw new Error('Not a Ruby Marshal (.rxdata) file: missing \\x04\\x08 header');
    }

    let values;
    try {
        values = loadAll(bytes, LOAD_OPTIONS);
    } catch (e) {
        throw new Error(`Failed to parse Ruby Marshal data: ${e.message}`);
    }
    if (values.length === 0) {
        throw new Error('No Ruby Marshal values found in file');
    }

    let sections = findSections(bytes);
    if (sections && sections.length !== values.length) sections = null;
    return { values, sections };
}

/**
 * Serialize values back to .rxdata bytes. Sections whose index is in
 * modifiedIndices are re-dumped; all other sections reuse the exact
 * original bytes (this matters: a plain JS object cannot perfectly
 * reproduce every Ruby hash, e.g. integer keys come back as strings).
 * Falls back to dumping every value when sections are unknown.
 */
function serializeRxdata(originalData, sections, values, modifiedIndices) {
    const modified = new Set(modifiedIndices || []);
    if (!sections || sections.length !== values.length) {
        return dumpAll(values);
    }
    const bytes = toUint8Array(originalData);
    const parts = values.map((value, i) =>
        modified.has(i) ? dump(value) : bytes.subarray(sections[i].start, sections[i].end));
    const total = parts.reduce((sum, p) => sum + p.length, 0);
    const result = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
        result.set(part, offset);
        offset += part.length;
    }
    return result;
}

function tryDecode(bytes, encoding) {
    try {
        return new TextDecoder(encoding, { fatal: true }).decode(bytes);
    } catch (e) {
        return null;
    }
}

function hasBadChars(str) {
    for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i);
        if (c === 0xFFFD || c === 0x7F) return true;
        if (c < 0x20 && c !== 0x09 && c !== 0x0A && c !== 0x0D) return true;
    }
    return false;
}

// Decode raw string bytes for display only (raw values are never altered).
// Order: explicit :encoding tag if TextDecoder supports it, UTF-8,
// Shift_JIS (RGSS1 Japanese files), then Latin-1 if mostly printable.
// Returns null for binary-looking data (caller keeps the Uint8Array).
function bytesToDisplayString(bytes) {
    if (!(bytes instanceof Uint8Array)) return null;

    // :encoding ivar retained as an expando property in binary mode.
    let hintedEncoding = null;
    for (const sym of Object.getOwnPropertySymbols(bytes)) {
        if (Symbol.keyFor(sym) === 'encoding') {
            const raw = bytes[sym];
            hintedEncoding = typeof raw === 'string' ? raw
                : raw instanceof Uint8Array ? tryDecode(raw, 'utf-8') : null;
            break;
        }
    }
    if (hintedEncoding) {
        const decoded = tryDecode(bytes, hintedEncoding);
        if (decoded !== null && !hasBadChars(decoded)) return decoded;
        // Single-byte encodings TextDecoder lacks (CP850, IBM437, ...):
        // Latin-1 is a close display approximation for letters.
        if (/^(cp|ibm|windows-125|iso-8859)/i.test(hintedEncoding)) {
            const latin1 = new TextDecoder('iso-8859-1').decode(bytes);
            if (!hasBadChars(latin1)) return latin1;
        }
    }

    const utf8 = tryDecode(bytes, 'utf-8');
    if (utf8 !== null && !hasBadChars(utf8)) return utf8;

    const shiftJis = tryDecode(bytes, 'shift-jis');
    if (shiftJis !== null && !hasBadChars(shiftJis)) return shiftJis;

    const latin1 = new TextDecoder('iso-8859-1').decode(bytes);
    let bad = 0;
    for (let i = 0; i < latin1.length; i++) {
        const c = latin1.charCodeAt(i);
        if (c === 0x7F || (c < 0x20 && c !== 0x09 && c !== 0x0A && c !== 0x0D)) bad++;
    }
    if (latin1.length === 0 || bad / latin1.length < 0.05) return latin1;
    return null;
}

function isRubyObjectLike(value) {
    return value !== null && typeof value === 'object'
        && !(value instanceof Uint8Array)
        && Object.prototype.hasOwnProperty.call(value, 'class')
        && typeof value.class === 'symbol';
}

function rubyClassName(value) {
    const cls = value.class;
    if (typeof cls === 'symbol') {
        return Symbol.keyFor(cls) || cls.toString().replace(/^Symbol\(/, '').replace(/\)$/, '');
    }
    return String(cls);
}

// Convert a raw parsed value into the plain structure the tree/editor UI
// displays. This is a display copy only; saving always uses the raw values.
// Ruby objects become { '@rb:object': { '@rb:class': <name>,
// '@rb:attributes': { '@name': ..., ... } } } (names the renderer already
// knows how to navigate). Shared/cyclic references (common in saves, where
// Marshal links '@' make one object reachable from many places) are shown
// as { '@rb:link': ... } instead of recursing forever.
function toDisplayValue(value, seen) {
    if (value === null || typeof value !== 'object') return value;
    if (value instanceof Uint8Array) {
        const decoded = bytesToDisplayString(value);
        return decoded === null ? value : decoded;
    }
    if (value instanceof Date || value instanceof RegExp) return value;

    seen = seen || new Set();
    if (seen.has(value)) return { '@rb:link': '<shared or cyclic reference>' };
    seen.add(value);

    if (Array.isArray(value)) {
        return value.map(item => toDisplayValue(item, seen));
    }

    if (isRubyObjectLike(value)) {
        const attributes = {};
        // RubyStruct: members are stored in a non-enumerable own property.
        if (Object.prototype.hasOwnProperty.call(value, 'members')
            && value.members && typeof value.members === 'object') {
            const members = value.members;
            for (const sym of Object.getOwnPropertySymbols(members)) {
                attributes[Symbol.keyFor(sym) || sym.toString()] = toDisplayValue(members[sym], seen);
            }
            for (const key of Object.keys(members)) {
                attributes[key] = toDisplayValue(members[key], seen);
            }
        }
        for (const sym of Object.getOwnPropertySymbols(value)) {
            attributes[Symbol.keyFor(sym) || sym.toString()] = toDisplayValue(value[sym], seen);
        }
        for (const key of Object.keys(value)) {
            if (key === 'class' || key === '__ruby_extends__') continue;
            attributes[key] = toDisplayValue(value[key], seen);
        }
        return {
            '@rb:object': {
                '@rb:class': rubyClassName(value),
                '@rb:attributes': attributes
            }
        };
    }

    const out = {};
    for (const key of Object.keys(value)) {
        out[key] = toDisplayValue(value[key], seen);
    }
    for (const sym of Object.getOwnPropertySymbols(value)) {
        out[Symbol.keyFor(sym) || sym.toString()] = toDisplayValue(value[sym], seen);
    }
    if (Object.prototype.hasOwnProperty.call(value, '__ruby_default__')) {
        out['@rb:default'] = toDisplayValue(value.__ruby_default__, seen);
    }
    return out;
}

module.exports = {
    parseRxdata,
    serializeRxdata,
    toDisplayValue,
    bytesToDisplayString,
    findSections,
    findValueEnd,
    toUint8Array,
    isRubyObjectLike,
    rubyClassName,
    LOAD_OPTIONS
};
