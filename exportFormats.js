// exportFormats.js - serialize parsed .rxdata values to human-readable text.
//
// Input is the array of raw top-level Marshal values (paneData.rawObjects
// in the renderer). Each value is first run through rxdata.toDisplayValue()
// (Ruby objects become {'@rb:object': {'@rb:class': ..., '@rb:attributes':
// {...}}}, strings decode where possible, shared/cyclic refs become link
// markers) and then normalizeForExport() reshapes that into a neutral tree:
//
//   Ruby object  -> { $class: 'RPG::Item', attributes: { '@name': 'Potion' } }
//   binary bytes -> { $binary: '<base64>', $bytes: 9 }
//   symbol/date/regexp/non-finite number/link -> { $symbol|$date|$regexp|
//                   $number|$link: '...' }
//
// The serializers below (JSON, YAML, XML, plain-text tree, flattened CSV)
// all render that same normalized tree, so every format shows the same data.

const { toDisplayValue, bytesToDisplayString, isRubyObjectLike } = require('./rxdata');

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function bytesToBase64(bytes) {
    let out = '';
    for (let i = 0; i < bytes.length; i += 3) {
        const a = bytes[i];
        const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
        const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
        out += B64_ALPHABET[a >> 2];
        out += B64_ALPHABET[((a & 3) << 4) | (b >> 4)];
        out += i + 1 < bytes.length ? B64_ALPHABET[((b & 15) << 2) | (c >> 6)] : '=';
        out += i + 2 < bytes.length ? B64_ALPHABET[c & 63] : '=';
    }
    return out;
}

function symbolName(sym) {
    return Symbol.keyFor(sym) || sym.toString().replace(/^Symbol\(/, '').replace(/\)$/, '');
}

function normalizeForExport(value) {
    const display = toDisplayValue(value);
    return normalizeDisplay(display);
}

function normalizeDisplay(node) {
    if (node === null) return null;
    const t = typeof node;
    if (t === 'string' || t === 'boolean') return node;
    if (t === 'number') return Number.isFinite(node) ? node : { $number: String(node) };
    if (t === 'symbol') return { $symbol: symbolName(node) };
    if (t === 'undefined') return { $undefined: true };

    if (node instanceof Uint8Array) {
        // toDisplayValue already decoded printable strings; anything left
        // is genuine binary data.
        return { $binary: bytesToBase64(node), $bytes: node.length };
    }
    if (node instanceof Date) {
        return { $date: Number.isNaN(node.getTime()) ? 'Invalid Date' : node.toISOString() };
    }
    if (node instanceof RegExp) return { $regexp: String(node) };
    if (Array.isArray(node)) return node.map(normalizeDisplay);

    if (Object.prototype.hasOwnProperty.call(node, '@rb:object')) {
        const inner = node['@rb:object'] || {};
        return {
            $class: inner['@rb:class'] !== undefined ? inner['@rb:class'] : null,
            attributes: normalizeDisplay(inner['@rb:attributes'] || {})
        };
    }
    if (Object.prototype.hasOwnProperty.call(node, '@rb:link')) {
        return { $link: String(node['@rb:link']) };
    }

    const out = {};
    for (const key of Object.keys(node)) {
        out[key === '@rb:default' ? '$default' : key] = normalizeDisplay(node[key]);
    }
    for (const sym of Object.getOwnPropertySymbols(node)) {
        out[symbolName(sym)] = normalizeDisplay(node[sym]);
    }
    return out;
}

function nodeType(node) {
    if (node === null) return 'null';
    if (Array.isArray(node)) return 'array';
    if (node && typeof node === 'object') {
        if ('$binary' in node) return 'binary';
        if ('$link' in node) return 'link';
        if ('$symbol' in node) return 'symbol';
        if ('$date' in node) return 'date';
        if ('$regexp' in node) return 'regexp';
        if ('$number' in node) return 'number';
        if ('$undefined' in node) return 'undefined';
        return 'object';
    }
    return typeof node;
}

const MARKER_KEYS = ['$binary', '$symbol', '$date', '$regexp', '$number', '$undefined', '$link'];

function isMarkerObject(node) {
    return node !== null && typeof node === 'object' && !Array.isArray(node)
        && MARKER_KEYS.some(k => Object.prototype.hasOwnProperty.call(node, k));
}

// Scalar rendering shared by XML/TXT/CSV (JSON/YAML handle scalars natively).
function scalarToString(node) {
    if (node === null) return '';
    if (typeof node === 'string') return node;
    if (typeof node === 'number' || typeof node === 'boolean') return String(node);
    if (node && typeof node === 'object') {
        if ('$binary' in node) return node.$binary;
        if ('$link' in node) return node.$link;
        if ('$symbol' in node) return node.$symbol;
        if ('$date' in node) return node.$date;
        if ('$regexp' in node) return node.$regexp;
        if ('$number' in node) return node.$number;
        if ('$undefined' in node) return 'undefined';
        if ('$class' in node) return node.$class || '';
    }
    return '';
}

function buildRoot(sections, format, meta) {
    const root = {};
    if (meta && meta.fileName) root.file = meta.fileName;
    if (meta && meta.exportedAt) root.exportedAt = meta.exportedAt;
    root.format = format;
    root.sections = sections;
    return root;
}

// --- JSON ---------------------------------------------------------------

function serializeJson(sections, meta) {
    return JSON.stringify(buildRoot(sections, 'json', meta), null, 2) + '\n';
}

// --- YAML ---------------------------------------------------------------

function yamlNeedsQuote(s) {
    if (s === '') return true;
    if (/[^\x20-\x7E]/.test(s)) return true; // controls / non-ASCII -> quoted is safest
    if (s !== s.trim()) return true;
    if (/^[-?:,\[\]{}#&*!|>'"%@`]/.test(s)) return true;
    if (/["\\]/.test(s)) return true;
    if (/:\s/.test(s) || s.endsWith(':') || /\s#/.test(s)) return true;
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) return true; // keep timestamps as strings
    if (/^(true|false|null|yes|no|on|off|~)$/i.test(s)) return true;
    if (/^[-+]?(\d[0-9_]*(\.[0-9_]*)?|\.[0-9]+)([eE][-+]?\d+)?$/.test(s)) return true;
    if (/^0x[0-9a-fA-F]+$/.test(s) || /^0o[0-7]+$/.test(s)) return true;
    return false;
}

function yamlString(s) {
    return yamlNeedsQuote(s) ? JSON.stringify(s) : s;
}

function yamlScalar(node) {
    if (node === null) return 'null';
    if (typeof node === 'boolean') return node ? 'true' : 'false';
    if (typeof node === 'number') return String(node);
    return yamlString(String(node));
}

function yamlLines(node, level) {
    const pad = '  '.repeat(level);
    if (node === null || typeof node !== 'object') return [pad + yamlScalar(node)];
    if (Array.isArray(node)) {
        if (node.length === 0) return [pad + '[]'];
        const lines = [];
        for (const item of node) {
            const sub = yamlLines(item, level + 1);
            if (item === null || typeof item !== 'object') {
                lines.push(`${pad}- ${yamlScalar(item)}`);
            } else {
                sub[0] = `${pad}- ${sub[0].slice((level + 1) * 2)}`;
                lines.push(...sub);
            }
        }
        return lines;
    }
    const entries = Object.entries(node);
    if (entries.length === 0) return [pad + '{}'];
    const lines = [];
    for (const [key, value] of entries) {
        const k = yamlString(key);
        if (value === null || typeof value !== 'object') {
            lines.push(`${pad}${k}: ${yamlScalar(value)}`);
        } else if (Array.isArray(value) && value.length === 0) {
            lines.push(`${pad}${k}: []`);
        } else if (!Array.isArray(value) && Object.keys(value).length === 0) {
            lines.push(`${pad}${k}: {}`);
        } else {
            lines.push(`${pad}${k}:`);
            lines.push(...yamlLines(value, level + 1));
        }
    }
    return lines;
}

function serializeYaml(sections, meta) {
    return yamlLines(buildRoot(sections, 'yaml', meta), 0).join('\n') + '\n';
}

// --- XML ----------------------------------------------------------------

function xmlEscapeText(s) {
    return String(s)
        .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '') // chars invalid in XML 1.0
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function xmlEscapeAttr(s) {
    return xmlEscapeText(s).replace(/"/g, '&quot;');
}

function sanitizeXmlName(name) {
    let n = String(name).replace(/^[@$]+/, '').replace(/[^A-Za-z0-9_.\-]/g, '_');
    if (!n) n = 'field';
    if (!/^[A-Za-z_]/.test(n)) n = `field_${n}`;
    if (/^xml/i.test(n)) n = `field_${n}`; // names starting "xml" are reserved
    return n;
}

function xmlAttrsString(attrs) {
    return Object.entries(attrs)
        .filter(([, v]) => v !== undefined && v !== null)
        .map(([k, v]) => ` ${k}="${xmlEscapeAttr(v)}"`)
        .join('');
}

function xmlLines(tag, node, level, extraAttrs) {
    const pad = '  '.repeat(level);
    const type = nodeType(node);
    const attrs = { ...(extraAttrs || {}), type };

    if (node === null) {
        return [`${pad}<${tag}${xmlAttrsString({ ...attrs, nil: 'true' })}/>`];
    }
    if (typeof node !== 'object' || isMarkerObject(node)) {
        if (node && typeof node === 'object' && '$binary' in node) attrs.bytes = node.$bytes;
        const text = scalarToString(node);
        const attrStr = xmlAttrsString(attrs);
        return [text === '' ? `${pad}<${tag}${attrStr}/>` : `${pad}<${tag}${attrStr}>${xmlEscapeText(text)}</${tag}>`];
    }
    if (Array.isArray(node)) {
        const attrStr = xmlAttrsString({ ...attrs, length: node.length });
        if (node.length === 0) return [`${pad}<${tag}${attrStr}/>`];
        const lines = [`${pad}<${tag}${attrStr}>`];
        node.forEach((item, i) => lines.push(...xmlLines('item', item, level + 1, { index: i })));
        lines.push(`${pad}</${tag}>`);
        return lines;
    }

    // Plain object or Ruby object ({$class, attributes}).
    const isRubyObject = '$class' in node;
    if (isRubyObject && node.$class) attrs.class = node.$class;
    const attrStr = xmlAttrsString(attrs);
    const lines = [`${pad}<${tag}${attrStr}>`];

    const emitEntry = (key, value, lvl) => {
        lines.push(...xmlLines(sanitizeXmlName(key), value, lvl, { key }));
    };
    if (isRubyObject) {
        for (const [key, value] of Object.entries(node)) {
            if (key === '$class') continue;
            if (key === 'attributes' && value && typeof value === 'object' && !Array.isArray(value)) {
                lines.push('  '.repeat(level + 1) + '<attributes>');
                for (const [ak, av] of Object.entries(value)) emitEntry(ak, av, level + 2);
                lines.push('  '.repeat(level + 1) + '</attributes>');
            } else {
                emitEntry(key, value, level + 1);
            }
        }
    } else {
        for (const [key, value] of Object.entries(node)) emitEntry(key, value, level + 1);
    }
    lines.push(`${pad}</${tag}>`);
    return lines;
}

function serializeXml(sections, meta) {
    const lines = ['<?xml version="1.0" encoding="UTF-8"?>'];
    const rootAttrs = { format: 'xml' };
    if (meta && meta.fileName) rootAttrs.file = meta.fileName;
    if (meta && meta.exportedAt) rootAttrs['exported-at'] = meta.exportedAt;
    lines.push(`<rxdata${xmlAttrsString(rootAttrs)}>`);
    sections.forEach((section, i) => lines.push(...xmlLines('section', section, 1, { index: i })));
    lines.push('</rxdata>');
    return lines.join('\n') + '\n';
}

// --- Plain-text tree ------------------------------------------------------

function formatTextScalar(node) {
    if (node === null) return 'null';
    if (typeof node === 'string') return JSON.stringify(node);
    if (typeof node === 'number' || typeof node === 'boolean') return String(node);
    if ('$binary' in node) {
        const b64 = node.$binary;
        const shown = b64.length > 60 ? `${b64.slice(0, 60)}…` : b64;
        return `<binary ${node.$bytes} bytes, base64: ${shown}>`;
    }
    if ('$link' in node) return `<link: ${node.$link}>`;
    if ('$symbol' in node) return `:${node.$symbol}`;
    if ('$date' in node) return node.$date;
    if ('$regexp' in node) return node.$regexp;
    if ('$number' in node) return node.$number;
    if ('$undefined' in node) return 'undefined';
    return scalarToString(node);
}

function textLines(label, node, level) {
    const pad = '  '.repeat(level);
    const prefix = label === '' ? pad : `${pad}${label}`;
    if (node === null || typeof node !== 'object' || isMarkerObject(node)) {
        const value = formatTextScalar(node);
        return [label === '' ? `${prefix}${value}` : `${prefix}: ${value}`];
    }
    if (Array.isArray(node)) {
        const lines = [label === '' ? `${pad}[${node.length}]` : `${prefix} [${node.length}]`];
        node.forEach((item, i) => lines.push(...textLines(String(i), item, level + 1)));
        return lines;
    }
    if ('$class' in node) {
        const lines = [label === '' ? `${pad}<${node.$class || 'object'}>` : `${prefix} <${node.$class || 'object'}>`];
        const attrs = node.attributes && typeof node.attributes === 'object' ? node.attributes : {};
        for (const [k, v] of Object.entries(attrs)) lines.push(...textLines(k, v, level + 1));
        for (const [k, v] of Object.entries(node)) {
            if (k === '$class' || k === 'attributes') continue;
            lines.push(...textLines(k, v, level + 1));
        }
        return lines;
    }
    const entries = Object.entries(node);
    const lines = [label === '' ? `${pad}{${entries.length}}` : `${prefix} {${entries.length}}`];
    for (const [k, v] of entries) lines.push(...textLines(k, v, level + 1));
    return lines;
}

function serializeText(sections, meta) {
    const lines = [];
    if (meta && meta.fileName) lines.push(`# File: ${meta.fileName}`);
    if (meta && meta.exportedAt) lines.push(`# Exported: ${meta.exportedAt}`);
    lines.push('# Format: text');
    lines.push('');
    sections.forEach((section, i) => {
        lines.push(`Section ${i}:`);
        lines.push(...textLines('', section, 1));
        lines.push('');
    });
    return lines.join('\n');
}

// --- CSV (flattened) ------------------------------------------------------

function flattenCsvRows(sections) {
    const rows = [['path', 'value', 'type']];
    const walk = (node, pathStr) => {
        const type = nodeType(node);
        let value = '';
        if (type === 'object' && '$class' in node) value = node.$class || '';
        else if (node === null || typeof node !== 'object' || isMarkerObject(node)) value = scalarToString(node);
        rows.push([pathStr, value, type]);

        if (Array.isArray(node)) {
            node.forEach((item, i) => walk(item, `${pathStr}.${i}`));
        } else if (node && typeof node === 'object' && !isMarkerObject(node)) {
            if ('$class' in node) {
                const attrs = node.attributes && typeof node.attributes === 'object' ? node.attributes : {};
                for (const [k, v] of Object.entries(attrs)) walk(v, `${pathStr}.attributes.${k}`);
                for (const [k, v] of Object.entries(node)) {
                    if (k === '$class' || k === 'attributes') continue;
                    walk(v, `${pathStr}.${k}`);
                }
            } else {
                for (const [k, v] of Object.entries(node)) walk(v, `${pathStr}.${k}`);
            }
        }
    };
    sections.forEach((section, i) => walk(section, String(i)));
    return rows;
}

function csvEscape(field) {
    const s = String(field);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function serializeCsv(sections) {
    return flattenCsvRows(sections).map(row => row.map(csvEscape).join(',')).join('\n') + '\n';
}

// --- Dispatch -------------------------------------------------------------

const EXPORT_FORMATS = {
    json: { extension: 'json', filterName: 'JSON File' },
    yaml: { extension: 'yaml', filterName: 'YAML File' },
    xml: { extension: 'xml', filterName: 'XML File' },
    txt: { extension: 'txt', filterName: 'Text File' },
    csv: { extension: 'csv', filterName: 'CSV File' }
};

function normalizeFormat(format) {
    const f = String(format || '').toLowerCase().trim();
    if (f === 'text' || f === 'plain') return 'txt';
    if (f === 'yml') return 'yaml';
    return f;
}

function ensureExtension(filePath, format) {
    const info = EXPORT_FORMATS[normalizeFormat(format)];
    if (!info) return filePath;
    const clean = String(filePath).replace(/[\\/]+$/, '');
    return new RegExp(`\\.${info.extension}$`, 'i').test(clean) ? clean : `${clean}.${info.extension}`;
}

function toSectionArray(values) {
    if (Array.isArray(values)) return values;
    if (values && typeof values === 'object' && !(values instanceof Uint8Array) && !isRubyObjectLike(values)) {
        // parsedData-style map { '0': ..., '1': ... } (numeric keys, sorted)
        const keys = Object.keys(values);
        if (keys.length && keys.every(k => /^\d+$/.test(k))) {
            return keys.sort((a, b) => Number(a) - Number(b)).map(k => values[k]);
        }
    }
    return [values];
}

/**
 * Serialize parsed .rxdata values to a human-readable text format.
 * @param {any[]} values raw top-level Marshal values (or a parsedData map)
 * @param {string} format 'json' | 'yaml' | 'xml' | 'txt' | 'csv'
 * @param {{fileName?: string, exportedAt?: string}} [meta]
 * @returns {string}
 */
function serializeExport(values, format, meta) {
    const fmt = normalizeFormat(format);
    if (!EXPORT_FORMATS[fmt]) {
        throw new Error(`Unsupported export format "${format}". Expected one of: ${Object.keys(EXPORT_FORMATS).join(', ')}`);
    }
    const sections = toSectionArray(values).map(v => normalizeForExport(v));
    switch (fmt) {
        case 'json': return serializeJson(sections, meta);
        case 'yaml': return serializeYaml(sections, meta);
        case 'xml': return serializeXml(sections, meta);
        case 'txt': return serializeText(sections, meta);
        case 'csv': return serializeCsv(sections);
        default: throw new Error(`Unsupported export format "${format}"`);
    }
}

module.exports = {
    serializeExport,
    normalizeForExport,
    bytesToBase64,
    ensureExtension,
    normalizeFormat,
    flattenCsvRows,
    sanitizeXmlName,
    EXPORT_FORMATS
};
