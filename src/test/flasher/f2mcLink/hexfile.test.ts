// F2MC-LINK 烧录文件解析与清洗单元测试（对齐官方 v0.3.0 hexfile.rs 严格校验规则）。
// 运行：npm run compile && npm run test:flasher
import { deepEqual, equal, ok, throws } from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { ChipDef } from '../../../flasher/f2mcLink/chipdef';
import { needsMappingDropConfirmation, parseHexImage, totalBytes } from '../../../flasher/f2mcLink/hexfile';
import { ProgError } from '../../../flasher/f2mcLink/errors';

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
const CHIP_8K: ChipDef = {
	name: 'MB95F632H',
	ranges: [
		[0x1000, 0x1FFF],
		[0xF000, 0xFFFF]
	],
	upperLow: 0xF000,
	flashBytes: 8 * 1024,
	fram: false
};
const HEX = '0123456789ABCDEF';

function hexLine(addr: number, recordType: number, data: number[]): string {
	const bytes = [data.length, (addr >> 8) & 0xFF, addr & 0xFF, recordType, ...data];
	const sum = bytes.reduce((acc, byte) => (acc + byte) & 0xFF, 0);
	const checksum = (~sum + 1) & 0xFF;
	return `:${[...bytes, checksum].map(byte => HEX[byte >> 4] + HEX[byte & 0xF]).join('')}\n`;
}

function srecRaw(type: string, addrBytes: number[], data: number[]): string {
	const bytes = [data.length + addrBytes.length + 1, ...addrBytes, ...data];
	const sum = bytes.reduce((acc, byte) => (acc + byte) & 0xFF, 0);
	const checksum = ~sum & 0xFF;
	return `S${type}${[...bytes, checksum].map(byte => HEX[byte >> 4] + HEX[byte & 0xF]).join('')}\n`;
}

function s1Line(addr: number, data: number[]): string {
	return srecRaw('1', [(addr >> 8) & 0xFF, addr & 0xFF], data);
}

describe('f2mcLink/hexfile', () => {
	it('Intel HEX 简单解析', () => {
		const image = parseHexImage(hexLine(0x8000, 0, [1, 2, 3]) + hexLine(0, 1, []), CHIP);
		equal(image.format, 'intelHex');
		equal(image.segments.length, 1);
		equal(image.segments[0].start, 0x8000);
		deepEqual([...image.segments[0].data], [1, 2, 3]);
		equal(image.warnings.length, 0);
		equal(needsMappingDropConfirmation(image), false);
	});

	it('剔除 NVR 区与 0xFFFC 安全位并告警（不触发越界确认）', () => {
		const text = hexLine(0x8000, 0, [0xAA]) + hexLine(0xFFBB, 0, [1, 2, 3]) + hexLine(0xFFFC, 0, [0x01]) + hexLine(0, 1, []);
		const image = parseHexImage(text, CHIP);
		equal(image.segments.length, 1);
		deepEqual([...image.segments[0].data], [0xAA]);
		equal(image.warnings.length, 2);
		equal(image.warnings[0].includes('NVR'), true);
		equal(image.warnings[1].includes('0xFFFC'), true);
		equal(needsMappingDropConfirmation(image), false);
	});

	it('低于 0x1000 为硬错误', () => {
		throws(
			() => parseHexImage(hexLine(0x0800, 0, [1]) + hexLine(0, 1, []), CHIP),
			(error: ProgError) => error.kind === 'hexFile'
		);
	});

	it('超出所选型号 Flash 映射：剔除并告警且记录 droppedOutOfRange 供擦除前确认', () => {
		const text = hexLine(0x9000, 0, [1, 2]) + hexLine(0x1000, 0, [9]) + hexLine(0xF000, 0, [3]) + hexLine(0, 1, []);
		const image = parseHexImage(text, CHIP_8K);
		deepEqual(
			image.segments.map(segment => segment.start),
			[0x1000, 0xF000]
		);
		equal(
			image.warnings.some(warning => warning.includes('型号')),
			true
		);
		equal(image.droppedOutOfRange, 2);
		equal(needsMappingDropConfirmation(image), true);
	});

	it('空洞不填充（拆分为独立区间）', () => {
		const image = parseHexImage(hexLine(0x8000, 0, [1]) + hexLine(0x8010, 0, [2]) + hexLine(0, 1, []), CHIP);
		equal(image.segments.length, 2);
	});

	it('S-record S1 解析', () => {
		const text = 'S0030000FC\n' + s1Line(0x8000, [0xDE, 0xAD, 0xBE, 0xEF]) + 'S9030000FC\n';
		const image = parseHexImage(text, CHIP);
		equal(image.format, 'srecord');
		equal(image.segments.length, 1);
		deepEqual([...image.segments[0].data], [0xDE, 0xAD, 0xBE, 0xEF]);
	});

	it('S-record 校验和错误检出', () => {
		const bad = s1Line(0x8000, [1, 2, 3]).replace(/..\n$/, '00\n');
		throws(() => parseHexImage(bad, CHIP));
	});

	it('Intel HEX 校验和错误检出', () => {
		const bad = hexLine(0x8000, 0, [1, 2, 3]).replace(/..\n$/, '00\n');
		throws(() => parseHexImage(bad, CHIP));
	});

	it('支持 type 02 扩展段地址，正确处理 type 03/05 起始地址记录忽略', () => {
		const text = hexLine(0, 2, [0x08, 0x00]) + hexLine(0x0010, 0, [0x11, 0x22]) + hexLine(0, 5, [0, 0, 0x80, 0x10]) + hexLine(0, 1, []);
		const image = parseHexImage(text, CHIP);
		deepEqual(
			image.segments.map(s => [s.start, [...s.data]]),
			[[0x8010, [0x11, 0x22]]]
		);
	});

	it('type 04 扩展线性地址非零导致超出 16 位空间：整条硬拒绝', () => {
		const text = hexLine(0, 4, [0x00, 0x01]) + hexLine(0x0000, 0, [0xAA]);
		throws(() => parseHexImage(text, CHIP), /超出目标 16 位地址空间/);
	});

	it('单条记录跨过 0xFFFF 边界（前半在有效 Flash 内）也整条硬拒绝，不做部分剔除', () => {
		const intel = hexLine(0xFFF0, 0, Array(32).fill(0x11)) + hexLine(0x8000, 0, [1]);
		throws(() => parseHexImage(intel, CHIP), /超出目标 16 位地址空间/);
		const s3 = srecRaw('3', [0x00, 0x00, 0xFF, 0xF8], Array(16).fill(0x22)) + s1Line(0x8000, [1]);
		throws(() => parseHexImage(s3, CHIP), /超出目标 16 位地址空间/);
	});

	it('S3 地址最高位 >=0x80000000 报 16 位地址空间越界而非负数/低位误判', () => {
		const s3 = srecRaw('3', [0x80, 0x00, 0x00, 0x00], [0xAA]);
		throws(() => parseHexImage(s3, CHIP), /超出目标 16 位地址空间/);
	});

	it('同地址不同字节冲突在解析阶段硬拒绝（绝不留给擦后 verify）', () => {
		const text = hexLine(0x8000, 0, [0xAA]) + hexLine(0x8000, 0, [0x55]);
		throws(
			() => parseHexImage(text, CHIP),
			(error: ProgError) => error.kind === 'hexFile' && error.message.includes('0x8000') && error.message.includes('冲突')
		);

		const overlap = hexLine(0x8000, 0, [1, 2, 3]) + hexLine(0x8001, 0, [0xEE]);
		throws(() => parseHexImage(overlap, CHIP), /冲突/);
	});

	it('完全相同的重复记录去重：只写一次、只计一次容量', () => {
		const text = hexLine(0x8000, 0, [1, 2, 3]) + hexLine(0x8000, 0, [1, 2, 3]) + hexLine(0x8001, 0, [2, 3]);
		const image = parseHexImage(text, CHIP);
		equal(image.segments.length, 1);
		equal(totalBytes(image), 3);
		deepEqual([...image.segments[0].data], [1, 2, 3]);
	});

	it('冲突检查在 NVR/映射过滤之后：被保护剔除区内的重复异值不误报冲突', () => {
		const text = hexLine(0x8000, 0, [0xAA]) + hexLine(0xFFBB, 0, [0x11]) + hexLine(0xFFBB, 0, [0x22]);
		const image = parseHexImage(text, CHIP);
		deepEqual([...image.segments[0].data], [0xAA]);
		equal(image.warnings[0].includes('2 字节'), true);
	});

	it('Intel HEX 记录类型与类型长度严格校验：count=0 的 type04、非零长度 EOF、未知类型均拒绝', () => {
		throws(() => parseHexImage(hexLine(0, 4, []) + hexLine(0x8000, 0, [1]), CHIP), /长度必须为 2/);
		throws(() => parseHexImage(hexLine(0x8000, 0, [1]) + hexLine(0, 1, [0]), CHIP), /EOF 记录长度必须为 0/);
		throws(() => parseHexImage(hexLine(0x8000, 0, [1]) + hexLine(0, 6, [1]), CHIP), /不支持的 Intel HEX 记录类型/);
	});

	it('Intel HEX 遇首个 EOF 即停止：EOF 后的越界数据与垃圾行均忽略（与官方 ihex 一致）', () => {
		const text = hexLine(0x8000, 0, [1, 2, 3]) + hexLine(0, 1, []) + hexLine(0x0900, 0, [9]) + 'garbage-line-after-eof\n';
		const image = parseHexImage(text, CHIP);
		deepEqual([...image.segments[0].data], [1, 2, 3]);
	});

	it('严格十六进制字符：拒绝 parseInt 会静默吞掉的 "1G"/"A!"（在 checksum 判断前即拦截）', () => {
		const good = hexLine(0x8000, 0, [0xAA]);
		const corruptedIntel = good.replace('AA', '1G');
		throws(() => parseHexImage(corruptedIntel, CHIP), /非法十六进制字符/);

		const s1 = s1Line(0x8000, [0xAA, 0xBB]);
		const corruptedSrec = s1.replace('AA', 'A!');
		throws(() => parseHexImage(corruptedSrec, CHIP), /非法十六进制字符/);
	});

	it('S-record 严格行格式：非 S 行首、奇数尾半字节、超长行、非 ASCII 均拒绝；小写 s 可接受', () => {
		const validHead = 'S0030000FC\n';
		const badPrefix = s1Line(0x8000, [1, 2]).replace(/^S1/, '00');
		throws(() => parseHexImage(validHead + badPrefix, CHIP), /记录格式错误/);

		const oddTail = s1Line(0x8000, [1, 2, 3]).trimEnd() + 'F\n';
		throws(() => parseHexImage(validHead + oddTail, CHIP), /偶数/);

		const tooLong = 'S1' + 'A'.repeat(513) + '\n';
		throws(() => parseHexImage(validHead + tooLong, CHIP), /记录格式错误/);

		const nonAscii = s1Line(0x8000, [1, 2]).replace('0102', '中02'); // 即使字符数偶数也含非 ASCII
		throws(() => parseHexImage(validHead + nonAscii, CHIP), /记录格式错误/);

		const lower = 's0030000fc\n' + s1Line(0x8000, [0xCA, 0xFE]).toLowerCase() + 's9030000fc\n';
		const image = parseHexImage(lower, CHIP);
		deepEqual([...image.segments[0].data], [0xCA, 0xFE]);
	});

	it('S2 三字节地址解析正常', () => {
		const s2 = srecRaw('2', [0x00, 0x80, 0x00], [0x12, 0x34]);
		const image = parseHexImage(s2, CHIP);
		ok(image.format === 'srecord');
		equal(image.segments[0].start, 0x8000);
		deepEqual([...image.segments[0].data], [0x12, 0x34]);
	});
});
