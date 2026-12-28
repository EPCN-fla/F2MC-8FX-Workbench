// 读取结果编码：按物理地址分段保存，先在内存完成转换再交由调用侧写盘。
// 对齐官方 v0.3.0 hmi/crates/f2mc-core/src/readout.rs。
// - Full BIN：按物理地址升序紧密拼接各段，不填充段间空洞（不含地址信息，仅为紧凑备份归档）。
// - HEX / S-record（Full）：保留物理地址记录，跳过未读取的段间空洞，包含 NVR 与保护码。
// - HEX / S-record（Compact）：排除 NVR 区 0xFFBB~0xFFBF 与安全位 0xFFFC，跳过整 16B 全 0xFF 的块（绝滤单字节防移位）。
// - 若最终没有任何数据记录，抛错且不返回内容，保证调用侧不会生成或覆盖出仅含结束记录的不可用文件。

import { FLASH_HIGH } from './chipdef';
import { ProgError } from './errors';
import { NVR_HIGH, NVR_LOW, SECURE_ADDR } from './new8fx';

export const ReadMode = {
	Full: 'full',
	Compact: 'compact'
} as const;
export type ReadMode = (typeof ReadMode)[keyof typeof ReadMode];

export const ReadFormat = {
	IntelHex: 'intelHex',
	SRecord: 'srecord',
	Binary: 'binary'
} as const;
export type ReadFormat = (typeof ReadFormat)[keyof typeof ReadFormat];

export class Readout {
	public constructor(public readonly segments: ReadonlyArray<readonly [number, Buffer]>) {}

	public totalBytes(): number {
		return this.segments.reduce((sum, [, bytes]) => sum + bytes.length, 0);
	}

	/** 在内存中编码为文件字节；失败抛错时不产生任何文件内容 */
	public encode(mode: ReadMode, format: ReadFormat): Buffer {
		if (mode !== ReadMode.Full && mode !== ReadMode.Compact) {
			throw new ProgError('badParam', `未知的读回导出模式：${String(mode)}`);
		}
		if (format !== ReadFormat.IntelHex && format !== ReadFormat.SRecord && format !== ReadFormat.Binary) {
			throw new ProgError('badParam', `未知的读回导出格式：${String(format)}`);
		}

		const ordered = [...this.segments].sort((a, b) => a[0] - b[0]);
		if (format === ReadFormat.Binary) {
			if (mode === ReadMode.Compact) {
				throw new ProgError('badParam', '精简镜像需要保留地址，请选择 HEX 或 MHX。');
			}
			// 仅完整 BIN 按物理地址顺序紧密拼接各段，不填充段间空洞
			return Buffer.concat(ordered.map(([, data]) => data));
		}

		const allowed: ReadonlyArray<readonly [number, number]> =
			mode === ReadMode.Full
				? [[0, FLASH_HIGH]]
				: [
						[0, NVR_LOW - 1],
						[NVR_HIGH + 1, SECURE_ADDR - 1],
						[SECURE_ADDR + 1, FLASH_HIGH]
					];

		const srec = format === ReadFormat.SRecord;
		const lines: string[] = [];
		if (srec) {
			lines.push('S0030000FC');
		}
		let wroteData = false;
		for (const [base, bytes] of ordered) {
			// 先与特殊地址区间求交集切分，再按实际物理地址分块生成记录，避免删除字节导致后续地址移位
			for (const [rangeStart, rangeEnd] of allowed) {
				const start = Math.max(base, rangeStart);
				const endExclusive = Math.min(base + bytes.length, rangeEnd + 1);
				if (start >= endExclusive) {
					continue;
				}
				const slice = bytes.subarray(start - base, endExclusive - base);
				for (let off = 0; off < slice.length; off += 16) {
					const chunk = slice.subarray(off, off + 16);
					if (mode === ReadMode.Compact && chunk.every(b => b === 0xFF)) {
						continue;
					}
					lines.push(writeRecordLine(start + off, chunk, srec));
					wroteData = true;
				}
			}
		}

		if (!wroteData) {
			throw new ProgError('badParam', '精简后无程序数据（或读取结果为空），未生成文件。请选择完整模式备份 Flash。');
		}
		lines.push(srec ? 'S9030000FC' : ':00000001FF');
		return Buffer.from(lines.join('\n') + '\n', 'ascii');
	}
}

function h2(value: number): string {
	return value.toString(16).toUpperCase().padStart(2, '0');
}

function writeRecordLine(addr: number, data: Buffer, srec: boolean): string {
	const count = data.length + (srec ? 3 : 0); // S-record 字节数含地址 2B + checksum 1B；Intel HEX 首字节为纯数据长度
	const hi = (addr >> 8) & 0xFF;
	const lo = addr & 0xFF;
	const hexData = Array.from(data, h2).join('');
	if (srec) {
		let sum = (count + hi + lo) & 0xFF;
		for (const b of data) {
			sum = (sum + b) & 0xFF;
		}
		const checksum = ~sum & 0xFF;
		return `S1${h2(count)}${h2(hi)}${h2(lo)}${hexData}${h2(checksum)}`;
	}
	let sum = (count + hi + lo) & 0xFF;
	for (const b of data) {
		sum = (sum + b) & 0xFF;
	}
	const checksum = -sum & 0xFF;
	return `:${h2(count)}${h2(hi)}${h2(lo)}00${hexData}${h2(checksum)}`;
}

export interface ReadoutExportOption {
	/** QuickPick 显示标题 */
	label: string;
	/** QuickPick 详细说明 */
	detail: string;
	/** 编码模式 */
	mode: ReadMode;
	/** 编码格式 */
	format: ReadFormat;
	/** 建议文件扩展名（不含点） */
	ext: string;
	/** 默认文件名中的用途标识（仅字母短横线） */
	tag: string;
}

/** 官方支持且适合备份的 5 种导出组合（Full/Compact × HEX/S-record + Full BIN；Compact BIN 无意义不提供） */
export function listReadoutExportOptions(): ReadonlyArray<ReadoutExportOption> {
	return [
		{
			label: 'Intel HEX — 完整备份（Full，含校准区与安全位）',
			detail: '保留全部物理地址与读取内容；再烧回本插件时仍会按导入规则剔除 NVR/安全位',
			mode: ReadMode.Full,
			format: ReadFormat.IntelHex,
			ext: 'hex',
			tag: 'full'
		},
		{
			label: 'S-record (MHX) — 完整备份（Full，含校准区与安全位）',
			detail: '保留物理地址的 S1 记录；再烧时按导入规则保护 NVR/安全位',
			mode: ReadMode.Full,
			format: ReadFormat.SRecord,
			ext: 'mhx',
			tag: 'full'
		},
		{
			label: 'Intel HEX — 精简导出（Compact，去空白并保护校准）',
			detail: '剔除 NVR(0xFFBB~0xFFBF) 与安全位(0xFFFC) 并跳过全 0xFF 的 16B 块；若精简后全空则不生成文件',
			mode: ReadMode.Compact,
			format: ReadFormat.IntelHex,
			ext: 'hex',
			tag: 'compact'
		},
		{
			label: 'S-record (MHX) — 精简导出（Compact，去空白并保护校准）',
			detail: '剔除 NVR/安全位并跳过全 0xFF 的 16B 块；若精简后全空则不生成文件',
			mode: ReadMode.Compact,
			format: ReadFormat.SRecord,
			ext: 'mhx',
			tag: 'compact'
		},
		{
			label: 'Binary (BIN) — 完整紧凑备份（Full，不含空洞填充）',
			detail: '按物理地址升序紧密拼接各 RC 段，不含地址信息、不填充段间空洞；不能直接回烧，仅作紧凑归档',
			mode: ReadMode.Full,
			format: ReadFormat.Binary,
			ext: 'bin',
			tag: 'full-bin'
		}
	];
}

/** 生成安全的默认导出文件名（型号中非 [A-Z0-9_-] 字符替换为下划线） */
export function defaultReadoutFileName(chipName: string, option: ReadoutExportOption): string {
	const safeChip = chipName.toUpperCase().replace(/[^A-Z0-9_-]/g, '_') || 'TARGET';
	return `${safeChip}-flash-${option.tag}.${option.ext}`;
}
