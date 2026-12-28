// Readout 导出编码单元测试（对齐官方 readout.rs 行为）。
import { deepEqual, equal, ok, throws } from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { ChipDef } from '../../../flasher/f2mcLink/chipdef';
import { parseHexImage, totalBytes } from '../../../flasher/f2mcLink/hexfile';
import { defaultReadoutFileName, listReadoutExportOptions, ReadFormat, ReadMode, Readout } from '../../../flasher/f2mcLink/readout';

const CHIP: ChipDef = {
	name: 'MB95F636H',
	ranges: [
		[0x1000, 0x1FFF],
		[0x8000, 0xFFFF]
	],
	upperLow: 0x8000,
	flashBytes: 36 * 1024,
	fram: false
};

function parseLines(buf: Buffer): string[] {
	const s = buf.toString('ascii');
	ok(s.endsWith('\n'));
	return s.slice(0, -1).split('\n');
}

function hexRecordBytes(line: string): number[] {
	equal(line[0], ':');
	const bytes: number[] = [];
	for (let i = 1; i < line.length; i += 2) {bytes.push(Number.parseInt(line.slice(i, i + 2), 16));}
	const count = bytes[0];
	equal(bytes.length, count + 5, 'HEX 字节计数与行长一致');
	equal(
		bytes.reduce((a, b) => (a + b) & 0xFF, 0),
		0,
		'HEX 校验和有效'
	);
	return bytes;
}

function srecRecordBytes(line: string): number[] {
	ok(line.startsWith('S1'), '导出 S-record 数据记录统一使用 S1');
	const bytes: number[] = [];
	for (let i = 2; i < line.length; i += 2) {bytes.push(Number.parseInt(line.slice(i, i + 2), 16));}
	const count = bytes[0];
	equal(bytes.length, count + 1, 'SREC 字节计数与行长一致');
	equal(
		bytes.reduce((a, b) => (a + b) & 0xFF, 0),
		0xFF,
		'SREC 校验和有效'
	);
	return bytes;
}

describe('f2mcLink/readout 导出编码', () => {
	it('Full BIN 按地址升序紧密拼接不填充空洞；Compact BIN 拒绝且不产生内容', () => {
		const r = new Readout([
			[0x8000, Buffer.from([1, 2, 3])],
			[0x1000, Buffer.from([0xAA, 0xBB])] // 故意乱序传入，encode 内仍按物理地址升序拼接
		]);
		deepEqual([...r.encode(ReadMode.Full, ReadFormat.Binary)], [0xAA, 0xBB, 1, 2, 3]);
		equal(r.totalBytes(), 5);
		throws(() => r.encode(ReadMode.Compact, ReadFormat.Binary), /精简镜像需要保留地址/);
	});

	it('Full HEX / S-record 包含 NVR 与安全位、类型/头尾/行尾/记录长度正确', () => {
		const r = new Readout([
			[0xFFBB, Buffer.from([0xAA, 0xBB, 0xCC, 0xDD, 0xEE])], // 0xFFBB~0xFFBF 完整 NVR 区
			[0xFFFC, Buffer.from([0x01])] // 0xFFFC 安全位
		]);
		const hexLines = parseLines(r.encode(ReadMode.Full, ReadFormat.IntelHex));
		equal(hexLines[hexLines.length - 1], ':00000001FF');
		const hexAddrs = new Set<number>();
		for (const l of hexLines.slice(0, -1)) {
			const b = hexRecordBytes(l);
			equal(b[3], 0x00, '不出现扩展地址记录');
			ok(b[0] <= 16, '单条记录数据长度 ≤16B');
			const a = (b[1] << 8) | b[2];
			for (let i = 0; i < b[0]; i++) {hexAddrs.add(a + i);}
		}
		for (let a = 0xFFBB; a <= 0xFFBF; a++) {ok(hexAddrs.has(a), `Full 包含 NVR 地址 0x${a.toString(16)}`);}
		ok(hexAddrs.has(0xFFFC));

		const sLines = parseLines(r.encode(ReadMode.Full, ReadFormat.SRecord));
		equal(sLines[0], 'S0030000FC');
		equal(sLines[sLines.length - 1], 'S9030000FC');
		const sAddrs = new Set<number>();
		for (const l of sLines.slice(1, -1)) {
			const b = srecRecordBytes(l);
			const a = (b[1] << 8) | b[2];
			const dataLen = b[0] - 3;
			for (let i = 0; i < dataLen; i++) {sAddrs.add(a + i);}
		}
		ok(sAddrs.has(0xFFBB) && sAddrs.has(0xFFFC));
	});

	it('Compact 排除整个 NVR 0xFFBB~0xFFBF 与 0xFFFC 且后续物理地址绝不移位（HEX 与 SREC 一致）', () => {
		const base = 0xFFB0;
		const data = Buffer.from(Array.from({ length: 0x50 }, (_, i) => (i % 254) + 1)); // 无 0xFF 字节，避免与全 FF 跳过混淆
		const r = new Readout([[base, data]]);

		const hexLines = parseLines(r.encode(ReadMode.Compact, ReadFormat.IntelHex));
		const exported = new Map<number, number>();
		for (const l of hexLines.slice(0, -1)) {
			const b = hexRecordBytes(l);
			const a = (b[1] << 8) | b[2];
			for (let i = 0; i < b[0]; i++) {exported.set(a + i, b[4 + i]);}
		}
		// 期望保留的字节数：0xFFB0~0xFFBA(11B) + 0xFFC0~0xFFFB(60B) + 0xFFFD~0xFFFF(3B) = 74B
		equal(exported.size, 74);
		for (const [addr, byte] of exported) {
			ok((addr >= 0xFFB0 && addr <= 0xFFBA) || (addr >= 0xFFC0 && addr <= 0xFFFB) || addr >= 0xFFFD, `地址 0x${addr.toString(16)} 不在允许区间`);
			equal(byte, data[addr - base], `物理地址 0x${addr.toString(16)} 的字节值未发生移位`);
		}

		const sLines = parseLines(r.encode(ReadMode.Compact, ReadFormat.SRecord));
		const sExported = new Map<number, number>();
		for (const l of sLines.slice(1, -1)) {
			const b = srecRecordBytes(l);
			const a = (b[1] << 8) | b[2];
			const dl = b[0] - 3;
			for (let i = 0; i < dl; i++) {sExported.set(a + i, b[3 + i]);}
		}
		equal(sExported.size, 74);
		for (const [addr, byte] of sExported) {
			equal(byte, data[addr - base]);
		}
	});

	it('Compact 只跳过整 16B 全 0xFF 块；含非 FF 的块整 16B 原样保留', () => {
		const block2 = Buffer.alloc(16, 0xFF);
		block2[15] = 0x42;
		const r = new Readout([[0x1000, Buffer.concat([Buffer.alloc(16, 0xFF), block2])]]);
		const lines = parseLines(r.encode(ReadMode.Compact, ReadFormat.IntelHex)).slice(0, -1);
		equal(lines.length, 1, '第一块全 FF 跳过，只输出第二条记录');
		const b = hexRecordBytes(lines[0]);
		equal((b[1] << 8) | b[2], 0x1010);
		equal(b[0], 16, '第二块整 16B 完整写出');
		deepEqual(b.slice(4, 4 + b[0]), [...block2]);
	});

	it('Compact 全空或空 Readout 抛错不生成文件内容；Full 全 FF 仍正常导出', () => {
		const allFF = new Readout([[0x1000, Buffer.alloc(64, 0xFF)]]);
		throws(() => allFF.encode(ReadMode.Compact, ReadFormat.IntelHex), /精简后无程序数据/);
		throws(() => allFF.encode(ReadMode.Compact, ReadFormat.SRecord), /精简后无程序数据/);
		throws(() => new Readout([]).encode(ReadMode.Full, ReadFormat.IntelHex), /未生成文件/);
		const full = parseLines(allFF.encode(ReadMode.Full, ReadFormat.IntelHex));
		ok(full.length > 2, 'Full 模式全 FF 数据也照常完整导出');
	});

	it('生成的 Full/Compact HEX 与 S-record 可被本插件烧录解析器解析还原数据', () => {
		const segA = Buffer.from(Array.from({ length: 50 }, (_, i) => (i * 13) & 0xFF));
		const segB = Buffer.from(Array.from({ length: 30 }, (_, i) => (i * 29 + 7) & 0xFF));
		const r = new Readout([
			[0x8000, segA],
			[0x9000, segB]
		]);
		for (const [fmt, expectedFmt] of [
			[ReadFormat.IntelHex, 'intelHex'],
			[ReadFormat.SRecord, 'srecord']
		] as const) {
			const fullImg = parseHexImage(r.encode(ReadMode.Full, fmt).toString('latin1'), CHIP);
			equal(fullImg.format, expectedFmt);
			equal(totalBytes(fullImg), 80);
			deepEqual(
				fullImg.segments.map(s => [s.start, [...s.data]]),
				[
					[0x8000, [...segA]],
					[0x9000, [...segB]]
				]
			);
		}
	});

	it('导出选项清单为 5 种有效组合且默认文件名安全规范', () => {
		const opts = listReadoutExportOptions();
		equal(opts.length, 5);
		equal(opts.some(o => o.mode === ReadMode.Compact && o.format === ReadFormat.Binary), false, '不提供 Compact BIN');
		deepEqual(opts.map(o => defaultReadoutFileName('mb95f636h', o)), [
			'MB95F636H-flash-full.hex',
			'MB95F636H-flash-full.mhx',
			'MB95F636H-flash-compact.hex',
			'MB95F636H-flash-compact.mhx',
			'MB95F636H-flash-full-bin.bin'
		]);
		equal(defaultReadoutFileName('MB/95 F 63:6H', opts[0]), 'MB_95_F_63_6H-flash-full.hex', '文件名特殊字符被替换为下划线');
	});
});
