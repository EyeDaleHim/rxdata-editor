#!/usr/bin/env node
/**
 * Test Suite: Export formats (exportFormats.js)
 *
 * Verifies JSON / YAML / XML / plain-text / CSV serialization of parsed
 * .rxdata values, including escaping/quoting edge cases and binary data.
 */

const assert = require('assert');
const { RubyObject } = require('@hyrious/marshal');
const {
    serializeExport,
    normalizeForExport,
    bytesToBase64,
    ensureExtension,
    normalizeFormat,
    flattenCsvRows,
    sanitizeXmlName
} = require('../exportFormats');

function u8(data) {
    return typeof data === 'string' ? new Uint8Array(Buffer.from(data, 'utf8')) : new Uint8Array(data);
}

function rubyObj(cls, ivars) {
    const obj = new RubyObject(Symbol.for(cls));
    for (const [key, value] of Object.entries(ivars)) obj[Symbol.for(key)] = value;
    return obj;
}

const META = { fileName: 'Game.rxdata', exportedAt: '2026-12-07T00:00:00.000Z' };

function makeValues() {
    const player = rubyObj('Game_Player', {
        '@name': u8('ASH & <Brock> "the" trainer'),
        '@money': 123456,
        '@party': [rubyObj('PokeBattle_Pokemon', { '@name': u8('PIKACHU'), '@level': 42 })],
        '@blob': u8([4, 8, 99, 200]),
        '@quoted': u8('123'),
        '@colon': u8('key: value # comment'),
        '@multi': u8('line1\nline2')
    });
    return [player, null, [null, rubyObj('RPG::Item', { '@name': u8('Potion') })], 777];
}

class ExportFormatsTests {
    constructor() {
        this.testResults = [];
    }

    check(name, fn) {
        try {
            fn();
            this.testResults.push({ name, passed: true });
            console.log(`[PASS] ${name}`);
        } catch (error) {
            this.testResults.push({ name, passed: false, error: error.message });
            console.log(`[FAIL] ${name}: ${error.message}`);
        }
    }

    async runAllTests() {
        console.log('=== EXPORT FORMATS TEST SUITE ===\n');
        const values = makeValues();

        this.check('normalizeForExport reshapes Ruby objects and binary data', () => {
            const n = normalizeForExport(values[0]);
            assert.strictEqual(n.$class, 'Game_Player');
            assert.strictEqual(n.attributes['@name'], 'ASH & <Brock> "the" trainer');
            assert.strictEqual(n.attributes['@party'][0].$class, 'PokeBattle_Pokemon');
            assert.strictEqual(n.attributes['@blob'].$bytes, 4);
            assert.deepStrictEqual(Buffer.from(n.attributes['@blob'].$binary, 'base64'), Buffer.from([4, 8, 99, 200]));
        });

        this.check('bytesToBase64 matches Buffer encoding', () => {
            for (const arr of [[], [1], [1, 2], [1, 2, 3], [255, 254, 253, 252, 251]]) {
                assert.strictEqual(bytesToBase64(u8(arr)), Buffer.from(arr).toString('base64'));
            }
        });

        this.check('JSON export parses back with expected structure', () => {
            const out = serializeExport(values, 'json', META);
            const parsed = JSON.parse(out);
            assert.strictEqual(parsed.file, 'Game.rxdata');
            assert.strictEqual(parsed.format, 'json');
            assert.strictEqual(parsed.sections.length, 4);
            assert.strictEqual(parsed.sections[0].$class, 'Game_Player');
            assert.strictEqual(parsed.sections[0].attributes['@party'][0].attributes['@name'], 'PIKACHU');
            assert.strictEqual(parsed.sections[1], null);
            assert.strictEqual(parsed.sections[3], 777);
            assert.strictEqual(parsed.sections[0].attributes['@quoted'], '123'); // stays a string
        });

        this.check('YAML export quotes ambiguous scalars and keys', () => {
            const out = serializeExport(values, 'yaml', META);
            assert.ok(out.startsWith('file: Game.rxdata\n'));
            assert.ok(out.includes('exportedAt: "2026-12-07T00:00:00.000Z"'), 'timestamp quoted');
            assert.ok(out.includes('"@name":'), '@-keys quoted');
            assert.ok(out.includes('"@quoted": "123"'), 'numeric string quoted');
            assert.ok(out.includes('"@colon": "key: value # comment"'), 'colon/hash quoted');
            assert.ok(out.includes('$class: Game_Player'));
            assert.ok(out.includes('- $class: PokeBattle_Pokemon'));
            assert.ok(out.includes('@multi') && out.includes('line1\\nline2'));
            assert.ok(!out.includes('\t'), 'no tabs');
        });

        this.check('XML export escapes text and uses valid element names', () => {
            const out = serializeExport(values, 'xml', META);
            assert.ok(out.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
            assert.ok(out.includes('<section index="0" type="object" class="Game_Player">'));
            assert.ok(out.includes('ASH &amp; &lt;Brock&gt; "the" trainer'));
            assert.ok(!out.includes('<Brock>'), 'raw tag from data must be escaped');
            assert.ok(out.includes('<name key="@name" type="string">PIKACHU</name>'));
            assert.ok(out.includes('<blob key="@blob" type="binary" bytes="4">BAhjyA==</blob>'));
            assert.ok(out.includes('<section index="1" type="null" nil="true"/>'));
            assert.strictEqual(sanitizeXmlName('@name'), 'name');
            assert.strictEqual(sanitizeXmlName('$class'), 'class');
            assert.strictEqual(sanitizeXmlName('123abc'), 'field_123abc');
        });

        this.check('plain-text export shows an indented tree', () => {
            const out = serializeExport(values, 'txt', META);
            assert.ok(out.includes('# File: Game.rxdata'));
            assert.ok(out.includes('Section 0:'));
            assert.ok(out.includes('<Game_Player>'));
            assert.ok(out.includes('@name: "ASH & <Brock>'));
            assert.ok(out.includes('@party [1]'));
            assert.ok(out.includes('0 <PokeBattle_Pokemon>'));
            assert.ok(out.includes('@blob: <binary 4 bytes, base64: BAhjyA==>'));
            assert.ok(out.includes('Section 1:\n  null'));
        });

        this.check('CSV export flattens paths and quotes fields', () => {
            const out = serializeExport(values, 'csv', META);
            const lines = out.split('\n');
            assert.strictEqual(lines[0], 'path,value,type');
            assert.ok(lines.includes('0,Game_Player,object'));
            assert.ok(lines.includes('0.attributes.@money,123456,number'));
            assert.ok(lines.includes('0.attributes.@party.0.attributes.@name,PIKACHU,string'));
            assert.ok(lines.includes('0.attributes.@blob,BAhjyA==,binary'));
            assert.ok(lines.includes('1,,null'));
            assert.ok(lines.includes('3,777,number'));
            // Field containing comma/quote/newline must be RFC4180-quoted.
            const tricky = serializeExport([u8('a,"b"\nc')], 'csv', {});
            assert.ok(tricky.includes('"a,""b""\nc"'), `quoted field missing in:\n${tricky}`);
            const rows = flattenCsvRows([normalizeForExport(values[0])]);
            assert.deepStrictEqual(rows[0], ['path', 'value', 'type']);
        });

        this.check('format aliases and extension helper', () => {
            assert.strictEqual(normalizeFormat('Text'), 'txt');
            assert.strictEqual(normalizeFormat('yml'), 'yaml');
            assert.strictEqual(normalizeFormat('JSON'), 'json');
            assert.strictEqual(ensureExtension('foo', 'json'), 'foo.json');
            assert.strictEqual(ensureExtension('foo.JSON', 'json'), 'foo.JSON');
            assert.strictEqual(ensureExtension('foo.txt', 'json'), 'foo.txt.json');
            assert.strictEqual(ensureExtension('a/b.yaml', 'yml'), 'a/b.yaml');
            assert.throws(() => serializeExport(values, 'pdf', META), /Unsupported export format/);
        });

        this.check('cyclic values export as link markers in every format', () => {
            const cyc = rubyObj('Cyc', { '@n': 1 });
            cyc[Symbol.for('@self')] = cyc;
            for (const fmt of ['json', 'yaml', 'xml', 'txt', 'csv']) {
                const out = serializeExport([cyc], fmt, META);
                assert.ok(out.includes('shared or cyclic reference'), `${fmt} missing link marker`);
            }
        });

        this.check('exports accept a parsedData-style numeric-keyed map', () => {
            const display = values.map(v => normalizeForExport(v));
            const asMap = { 0: values[0], 1: values[1] };
            const out = JSON.parse(serializeExport(asMap, 'json', META));
            assert.strictEqual(out.sections.length, 2);
            assert.strictEqual(out.sections[0].$class, display[0].$class);
        });

        this.printResults();
    }

    printResults() {
        const passed = this.testResults.filter(r => r.passed).length;
        console.log(`\n${passed}/${this.testResults.length} tests passed`);
    }
}

module.exports = ExportFormatsTests;

if (require.main === module) {
    (async () => {
        const suite = new ExportFormatsTests();
        await suite.runAllTests();
        process.exit(suite.testResults.every(r => r.passed) ? 0 : 1);
    })().catch(error => {
        console.error(`Test suite failed: ${error.message}`);
        process.exit(1);
    });
}
