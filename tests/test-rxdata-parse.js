#!/usr/bin/env node
/**
 * Test Suite: RXData / Ruby Marshal parsing (rxdata.js)
 *
 * Covers the format reverse-engineering behind the "only root {0} shows"
 * bug: .rxdata files are one or more back-to-back Marshal dumps, top-level
 * values may be arrays/hashes/primitives (not just Ruby objects), and the
 * bytes 0x04 0x08 can occur inside string data. All fixtures are built
 * in-memory with @hyrious/marshal, so no sample .rxdata files are needed.
 */

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { dump, dumpAll, RubyObject } = require('@hyrious/marshal');
const {
    parseRxdata,
    serializeRxdata,
    toDisplayValue,
    bytesToDisplayString
} = require('../rxdata');

function u8(data) {
    return typeof data === 'string' ? new Uint8Array(Buffer.from(data, 'utf8')) : new Uint8Array(data);
}

function rubyObj(cls, ivars) {
    const obj = new RubyObject(Symbol.for(cls));
    for (const [key, value] of Object.entries(ivars)) obj[Symbol.for(key)] = value;
    return obj;
}

function bytesEqual(a, b) {
    return a.length === b.length && a.every((v, i) => v === b[i]);
}

class RxdataParseTests {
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

    makeFixtures() {
        const item = rubyObj('RPG::Item', {
            '@name': u8('Potion'),
            '@price': 200,
            '@consumable': true
        });
        const player = rubyObj('Game_Player', {
            '@name': u8('ASH'),
            '@money': 123456,
            '@party': [rubyObj('PokeBattle_Pokemon', { '@name': u8('PIKACHU'), '@level': 42 })],
            // Binary string containing fake Marshal header bytes 04 08.
            '@blob': u8([4, 8, 4, 8, 99, 4, 8])
        });
        return { item, player };
    }

    async runAllTests() {
        console.log('=== RXDATA MARSHAL PARSING TEST SUITE ===\n');
        const { item, player } = this.makeFixtures();

        this.check('single dump with Array top level (Items.rxdata shape)', () => {
            const bytes = dump([null, item]);
            const { values, sections } = parseRxdata(bytes);
            assert.strictEqual(values.length, 1);
            assert.ok(Array.isArray(values[0]));
            assert.strictEqual(values[0].length, 2);
            assert.strictEqual(values[0][0], null);
            assert.strictEqual(Symbol.keyFor(values[0][1].class), 'RPG::Item');
            assert.deepStrictEqual(sections, [{ start: 0, end: bytes.length }]);
        });

        this.check('multi-dump save-like file: all section types kept', () => {
            const sectionsIn = [player, { key: 1 }, [null, item], null, 777];
            const bytes = dumpAll(sectionsIn);
            const { values, sections } = parseRxdata(bytes);

            assert.strictEqual(values.length, 5);
            assert.strictEqual(Symbol.keyFor(values[0].class), 'Game_Player');
            assert.strictEqual(values[1].key, 1);
            assert.ok(Array.isArray(values[2]));
            assert.strictEqual(values[3], null);
            assert.strictEqual(values[4], 777);

            // Sections tile the file exactly, in order.
            assert.strictEqual(sections.length, 5);
            assert.strictEqual(sections[0].start, 0);
            for (let i = 1; i < sections.length; i++) {
                assert.strictEqual(sections[i].start, sections[i - 1].end);
            }
            assert.strictEqual(sections[sections.length - 1].end, bytes.length);
        });

        this.check('embedded 0x04 0x08 bytes inside a string do not split sections', () => {
            const bytes = dumpAll([player, null]);
            const { values } = parseRxdata(bytes);
            const blob = values[0][Symbol.for('@blob')];
            assert.ok(bytesEqual(blob, u8([4, 8, 4, 8, 99, 4, 8])));
        });

        this.check('parseRxdata accepts a plain number[] (IPC-safe input)', () => {
            const bytes = Array.from(dump([1, 2, 3]));
            const { values } = parseRxdata(bytes);
            assert.deepStrictEqual(values, [[1, 2, 3]]);
        });

        this.check('invalid inputs throw clear errors', () => {
            assert.throws(() => parseRxdata(new Uint8Array(0)), /empty/);
            assert.throws(() => parseRxdata(u8([1, 2, 3, 4])), /header/);
            const truncated = dump(player).slice(0, 20);
            assert.throws(() => parseRxdata(truncated), /Failed to parse/);
        });

        this.check('serialize with no modifications is byte-identical', () => {
            const bytes = dumpAll([player, { a: 1 }, [null, item]]);
            const { values, sections } = parseRxdata(bytes);
            const out = serializeRxdata(bytes, sections, values, new Set());
            assert.ok(bytesEqual(out, bytes), `lengths ${out.length} vs ${bytes.length}`);
        });

        this.check('serialize re-dumps only modified sections', () => {
            const bytes = dumpAll([player, { a: 1 }, null]);
            const { values, sections } = parseRxdata(bytes);
            values[0][Symbol.for('@money')] = 999999;

            const out = serializeRxdata(bytes, sections, values, new Set([0]));
            const reparsed = parseRxdata(out);
            assert.strictEqual(reparsed.values.length, 3);
            assert.strictEqual(reparsed.values[0][Symbol.for('@money')], 999999);
            // Unmodified section 1 keeps its exact original bytes.
            const origSlice = bytes.subarray(sections[1].start, sections[1].end);
            const newSlice = out.subarray(reparsed.sections[1].start, reparsed.sections[1].end);
            assert.ok(bytesEqual(newSlice, origSlice));
        });

        this.check('display conversion exposes class name and decoded strings', () => {
            const display = toDisplayValue(player);
            assert.strictEqual(display['@rb:object']['@rb:class'], 'Game_Player');
            const attrs = display['@rb:object']['@rb:attributes'];
            assert.strictEqual(attrs['@name'], 'ASH');
            assert.strictEqual(attrs['@money'], 123456);
            assert.strictEqual(attrs['@party'][0]['@rb:object']['@rb:class'], 'PokeBattle_Pokemon');

            const arrDisplay = toDisplayValue([null, item]);
            assert.strictEqual(arrDisplay[1]['@rb:object']['@rb:attributes']['@name'], 'Potion');

            assert.strictEqual(toDisplayValue(777), 777);
            assert.strictEqual(toDisplayValue(null), null);
        });

        this.check('display conversion survives cyclic/shared references', () => {
            const cyc = rubyObj('Cyc', { '@n': 1 });
            cyc[Symbol.for('@self')] = cyc;
            const cycDisplay = toDisplayValue(cyc);
            assert.deepStrictEqual(
                cycDisplay['@rb:object']['@rb:attributes']['@self'],
                { '@rb:link': '<shared or cyclic reference>' });

            const shared = rubyObj('Shared', { '@x': 1 });
            const sharedDisplay = toDisplayValue([shared, shared]);
            assert.strictEqual(sharedDisplay[0]['@rb:object']['@rb:class'], 'Shared');
            assert.deepStrictEqual(sharedDisplay[1], { '@rb:link': '<shared or cyclic reference>' });
        });

        this.check('bytesToDisplayString decodes utf8/shift-jis, rejects binary', () => {
            assert.strictEqual(bytesToDisplayString(u8('héllo')), 'héllo');
            assert.strictEqual(bytesToDisplayString(u8('plain ascii')), 'plain ascii');
            // "こんにちは" in Shift_JIS
            const sjis = u8([0x82, 0xB1, 0x82, 0xF1, 0x82, 0xC9, 0x82, 0xBF, 0x82, 0xCD]);
            assert.strictEqual(bytesToDisplayString(sjis), 'こんにちは');
            assert.strictEqual(bytesToDisplayString(u8([0, 1, 2, 255, 254, 3, 7, 8, 9, 10, 0, 1, 2, 3])), null);
        });

        this.check('real .rxdata smoke test (optional, if a sample is present)', () => {
            const candidates = [
                path.join(__dirname, '..', 'dist', 'Items.rxdata'),
                process.env.RXDATA_TEST_FILE
            ].filter(Boolean);
            const sample = candidates.find(c => fs.existsSync(c));
            if (!sample) {
                console.log('  [SKIP] no sample .rxdata found (dist/Items.rxdata or $RXDATA_TEST_FILE)');
                return;
            }
            const { values, sections } = parseRxdata(new Uint8Array(fs.readFileSync(sample)));
            assert.ok(values.length >= 1);
            assert.ok(sections && sections[sections.length - 1].end === fs.statSync(sample).size);
            const display = toDisplayValue(values[0]);
            const firstItem = Array.isArray(display) ? display.find(v => v && typeof v === 'object') : display;
            assert.ok(firstItem && firstItem['@rb:object'], 'first value should display as a Ruby object/array of them');
        });

        this.printResults();
    }

    printResults() {
        const passed = this.testResults.filter(r => r.passed).length;
        console.log(`\n${passed}/${this.testResults.length} tests passed`);
    }
}

module.exports = RxdataParseTests;

if (require.main === module) {
    (async () => {
        const suite = new RxdataParseTests();
        await suite.runAllTests();
        const ok = suite.testResults.every(r => r.passed);
        process.exit(ok ? 0 : 1);
    })().catch(error => {
        console.error(`Test suite failed: ${error.message}`);
        process.exit(1);
    });
}
