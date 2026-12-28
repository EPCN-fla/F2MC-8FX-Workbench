// 烧录文件解析与清洗：Intel HEX / Motorola S-record 自动嗅探、越界过滤、
// NVR/安全位剔除、冲突/重复记录校验、连续区间合并。
// 对齐官方 v0.3.0 hmi/crates/f2mc-core/src/hexfile.rs（含 commit 11b7e13 的地址与冲突校验）。

import { FLASH_HIGH, FLASH_LOW, isValidAddr, rangesDesc, type ChipDef } from './chipdef';
import { ProgError } from './errors';
import { NVR_HIGH, NVR_LOW, SECURE_ADDR } from './new8fx';

export type HexFormat = 'intelHex' | 'srecord';

export function hexFormatLabel(format: HexFormat): string {
	return format === 'intelHex' ? 'Intel HEX' : 'Motorola S-record';
}

/** 清洗后的烧录镜像：若干连续区间（升序、已合并、互不重叠、无空洞填充） */
export interface HexImage {
	/** (起始地址, 数据)，按起始地址严格升序，互不重叠 */
	segments: Array<{ start: number; data: Buffer }>;
	/** 解析/清洗过程产生的警告 */
	warnings: string[];
	/** 嗅探到的文件格式 */
	format: HexFormat;
	/** 因超出所选型号 Flash 物理映射而被剔除的字节数（提示调用侧在擦除前确认） */
	droppedOutOfRange?: number;
}

/** 是否存在超出型号 Flash 映射而被剔除的数据（擦除前需要用户显式知情确认，区别于预期的 NVR/安全位剔除） */
export function needsMappingDropConfirmation(image: HexImage): boolean {
	return (image.droppedOutOfRange ?? 0) > 0;
}

export function totalBytes(image: HexImage): number {
	return image.segments.reduce((sum, segment) => sum + segment.data.length, 0);
}

/**
 * 解析烧录文件（Intel HEX / S-record 按内容自动嗅探）并清洗：
 * - 单条记录超出 16 位地址空间（>0xFFFF）：解析阶段整条硬错误（不允许截断或按字节剔除后继续）
 * - 越界 < 0x1000：硬错误
 * - NVR 区 0xFFBB~0xFFBF：剔除并告警（保护 CR 校准值）
 * - 0xFFFC 安全位：剔除并告警（由“写入安全位”选项单独处理）
 * - 超出所选型号 Flash 物理映射：剔除并告警（droppedOutOfRange 计数供擦除前确认）
 * - 完全相同的重复记录去重；同一保留地址出现不同字节：硬错误（在擦除前拒绝，绝不先擦再写冲突数据）
 */
export function parseHexImage(text: string, chip: ChipDef): HexImage {
	const format = sniffFormat(text);
	const sparse = format === 'intelHex' ? parseIntelHex(text) : parseSrecord(text);
	return wash(sparse, chip, format);
}

/** 内容嗅探：首个非空行 `:` → Intel HEX；`S`/`s` → S-record */
function sniffFormat(text: string): HexFormat {
	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) {
			continue;
		}
		if (line.startsWith(':')) {
			return 'intelHex';
		}
		if (line.toUpperCase().startsWith('S')) {
			return 'srecord';
		}
		throw ProgError.hexFile(`无法识别的文件格式（行: ${line.slice(0, 20)}）`);
	}
	throw ProgError.hexFile('空文件');
}

/** 严格解析恰好 2 个十六进制字符（不能用 parseInt 的前缀解析，否则 "1G"/"A!" 会被静默吞掉） */
function hexByte(text: string, lineNo: number): number {
	if (!/^[0-9A-Fa-f]{2}$/.test(text)) {
		throw ProgError.hexFile(`第 ${lineNo} 行: 非法十六进制字符`);
	}
	return Number.parseInt(text, 16);
}

// L2 只有 16 位地址。整条记录校验上界，不能先截断或只剔除越界字节，否则擦除后会把残缺镜像当成正常固件。
function appendRecord(out: Array<[number, number]>, addr: number, data: number[]): void {
	if (addr + data.length > FLASH_HIGH + 1) {
		throw ProgError.hexFile(`起始地址为 0x${addr.toString(16).toUpperCase()} 的记录超出目标 16 位地址空间。`);
	}
	for (let i = 0; i < data.length; i++) {
		out.push([addr + i, data[i]]);
	}
}

/** Intel HEX：数据记录(00) + 扩展段地址(02)/扩展线性地址(04)，严格类型长度与校验和，首个 EOF 后停止 */
function parseIntelHex(text: string): Array<[number, number]> {
	const sparse: Array<[number, number]> = [];
	let upperBase = 0;
	const lines = text.split(/\r?\n/);
	for (let index = 0; index < lines.length; index++) {
		const lineNo = index + 1;
		const line = lines[index].trim();
		if (!line) {
			continue;
		}
		if (!line.startsWith(':') || line.length < 11 || line.length % 2 === 0) {
			throw ProgError.hexFile(`第 ${lineNo} 行: Intel HEX 记录格式错误`);
		}
		const bytes: number[] = [];
		for (let i = 1; i < line.length; i += 2) {
			bytes.push(hexByte(line.slice(i, i + 2), lineNo));
		}
		const count = bytes[0];
		if (bytes.length !== count + 5) {
			throw ProgError.hexFile(`第 ${lineNo} 行: 字节计数不符`);
		}
		let sum = 0;
		for (const byte of bytes) {
			sum = (sum + byte) & 0xFF;
		}
		if (sum !== 0) {
			throw ProgError.hexFile(`第 ${lineNo} 行: 校验和错误`);
		}
		const address = (bytes[1] << 8) | bytes[2];
		const recordType = bytes[3];
		const data = bytes.slice(4, 4 + count);
		switch (recordType) {
			case 0x00:
				appendRecord(sparse, upperBase + address, data);
				break;
			case 0x01:
				if (count !== 0) {
					throw ProgError.hexFile(`第 ${lineNo} 行: EOF 记录长度必须为 0`);
				}
				// 与官方 ihex（stop_after_eof=true）一致：首个合法 EOF 后停止，忽略文件尾部其余内容
				return finishIntelHex(sparse);
			case 0x02:
				if (count !== 2) {
					throw ProgError.hexFile(`第 ${lineNo} 行: 扩展段地址记录(02)长度必须为 2`);
				}
				upperBase = (data[0] * 256 + data[1]) * 16;
				break;
			case 0x04:
				if (count !== 2) {
					throw ProgError.hexFile(`第 ${lineNo} 行: 扩展线性地址记录(04)长度必须为 2`);
				}
				upperBase = (data[0] * 256 + data[1]) * 65536;
				break;
			case 0x03:
			case 0x05:
				if (count !== 4) {
					throw ProgError.hexFile(`第 ${lineNo} 行: 起始地址记录(0${recordType})长度必须为 4`);
				}
				break; // 起始执行地址不参与烧录基址（与官方一致忽略）
			default:
				throw ProgError.hexFile(`第 ${lineNo} 行: 不支持的 Intel HEX 记录类型 0x${recordType.toString(16).toUpperCase().padStart(2, '0')}`);
		}
	}
	return finishIntelHex(sparse);
}

function finishIntelHex(sparse: Array<[number, number]>): Array<[number, number]> {
	if (sparse.length === 0) {
		throw ProgError.hexFile('无数据记录');
	}
	return sparse;
}

/** Motorola S-record：S1/S2/S3 数据记录；S0=头、S5=计数、S7/S8/S9=结束（均先验 checksum/count 后忽略） */
function parseSrecord(text: string): Array<[number, number]> {
	const sparse: Array<[number, number]> = [];
	const lines = text.split(/\r?\n/);
	for (let index = 0; index < lines.length; index++) {
		const lineNo = index + 1;
		const line = lines[index].trim();
		if (!line) {
			continue;
		}
		if (!/^[Ss]/.test(line) || !/^[\x00-\x7F]+$/.test(line) || line.length > 514) {
			throw ProgError.hexFile(`S-record 第 ${lineNo} 行: 记录格式错误`);
		}
		if (line.length % 2 !== 0) {
			throw ProgError.hexFile(`S-record 第 ${lineNo} 行: 非法十六进制字符（字符数应为偶数）`);
		}
		const bytes: number[] = [];
		for (let i = 2; i < line.length; i += 2) {
			bytes.push(hexByte(line.slice(i, i + 2), lineNo));
		}
		if (bytes.length < 2) {
			throw ProgError.hexFile(`S-record 第 ${lineNo} 行: 记录过短`);
		}
		let sum = 0;
		for (const byte of bytes) {
			sum = (sum + byte) & 0xFF;
		}
		if (sum !== 0xFF) {
			throw ProgError.hexFile(`S-record 第 ${lineNo} 行: 校验和错误`);
		}
		const count = bytes[0];
		if (count + 1 !== bytes.length) {
			throw ProgError.hexFile(`S-record 第 ${lineNo} 行: 字节计数不符`);
		}
		const type = line[1];
		const addrLen = type === '1' ? 2 : type === '2' ? 3 : type === '3' ? 4 : 0;
		if (addrLen === 0) {
			if (type === '0' || type === '5' || type === '7' || type === '8' || type === '9') {
				continue;
			}
			throw ProgError.hexFile(`S-record 第 ${lineNo} 行: 未知记录 S${type}`);
		}
		const dataLen = count - addrLen - 1;
		if (dataLen < 0) {
			throw ProgError.hexFile(`S-record 第 ${lineNo} 行: 字节计数不符`);
		}
		let addr = 0;
		for (const byte of bytes.slice(1, 1 + addrLen)) {
			addr = addr * 256 + byte; // 算术累积避免 << 在 S3 地址 >=0x80000000 时变有符号负数
		}
		appendRecord(sparse, addr, bytes.slice(1 + addrLen, count));
	}
	if (sparse.length === 0) {
		throw ProgError.hexFile('无 S-record 数据');
	}
	return sparse;
}

/** 清洗：过滤 + 精确去重 + 冲突拒绝 + 合并连续区间（空洞不填充，保证 segments 互不重叠） */
function wash(sparse: Array<[number, number]>, chip: ChipDef, format: HexFormat): HexImage {
	// 与 Rust (addr, byte) 元组排序一致：先按地址再按字节值排序，保证完全重复项相邻
	sparse.sort((left, right) => left[0] - right[0] || left[1] - right[1]);

	const warnings: string[] = [];
	let nvrDropped = 0;
	let secureDropped = 0;
	let belowLow = false;
	let outOfRange = 0;

	const kept = sparse.filter(([addr]) => {
		if (addr < FLASH_LOW) {
			belowLow = true;
			return false;
		}
		if (addr >= NVR_LOW && addr <= NVR_HIGH) {
			nvrDropped++;
			return false;
		}
		if (addr === SECURE_ADDR) {
			secureDropped++;
			return false;
		}
		if (!isValidAddr(chip, addr)) {
			outOfRange++;
			return false;
		}
		return true;
	});
	if (belowLow) {
		throw ProgError.hexFile(`数据低于 0x${FLASH_LOW.toString(16).toUpperCase().padStart(4, '0')}（越界硬错误）`);
	}
	if (nvrDropped > 0) {
		warnings.push(`剔除 NVR 区 0xFFBB~0xFFBF 共 ${nvrDropped} 字节（保护 CR 校准值）`);
	}
	if (secureDropped > 0) {
		warnings.push('剔除 0xFFFC 安全位（由“写入安全位”选项处理）');
	}
	if (outOfRange > 0) {
		warnings.push(`剔除超出 ${chip.name} Flash 映射（${rangesDesc(chip)}）共 ${outOfRange} 字节，请确认型号选择`);
	}
	if (kept.length === 0) {
		throw ProgError.hexFile('过滤后无可烧录数据（全部落在 NVR/安全位/越界区）');
	}

	// 与官方一致：冲突判定在 NVR/安全位/型号映射过滤之后，避免被剔除区的记录干扰冲突判断
	const unique: Array<[number, number]> = [];
	for (const pair of kept) {
		const last = unique[unique.length - 1];
		if (last && last[0] === pair[0] && last[1] === pair[1]) {
			continue; // 同地址同字节重复项去重，只写一次
		}
		unique.push(pair);
	}
	for (let i = 1; i < unique.length; i++) {
		if (unique[i][0] === unique[i - 1][0]) {
			const addrHex = unique[i][0].toString(16).toUpperCase().padStart(4, '0');
			throw ProgError.hexFile(`地址 0x${addrHex} 存在冲突数据。`);
		}
	}

	const merged: Array<{ start: number; bytes: number[] }> = [];
	for (const [addr, byte] of unique) {
		const last = merged[merged.length - 1];
		if (last && addr === last.start + last.bytes.length) {
			last.bytes.push(byte);
		} else {
			merged.push({ start: addr, bytes: [byte] });
		}
	}
	const segments = merged.map(segment => ({ start: segment.start, data: Buffer.from(segment.bytes) }));
	return { segments, warnings, format, droppedOutOfRange: outOfRange };
}
