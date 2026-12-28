// L1 vendor 命令收发：组帧、响应解析、重试白名单与迟到响应吸收。
// 对齐官方 v0.3.0 hmi/crates/f2mc-core/src/vendor.rs 与 docs/通信协议约定.md §2。
//
// 请求: [0x80] [CMD] [LEN_L] [LEN_H] [PAYLOAD(≤56B)]
// 响应: [0x80] [STATUS] [DATA...]

import { ProgError, StatusCode } from './errors';

/** CMSIS-DAP vendor 命令首字节（ARM 预留 0x80~0x9F） */
export const ID_DAP_VENDOR0 = 0x80;
/** 单包应用层载荷上限（v1/v2 两通道取最小余量） */
export const MAX_PAYLOAD = 56;

const CMD_PING = 0x01;
const CMD_GET_STATE = 0x0E;
/** 未授权低压确认以外的传输错误涉及擦写结果未知的命令（与官方 vendor.rs 列表一致） */
const WRITE_UNKNOWN_RESULT_CMDS = new Set([0x04, 0x08, 0x0F, 0x0B]); // ERASE, WRITE_COMMIT, WRITE_SECURE, CR_TRIM_WRITE

const CMD_NAMES: Record<number, string> = {
	0x01: 'PING',
	0x02: 'SET_POWER',
	0x03: 'ENTER_PGM',
	0x04: 'ERASE',
	0x05: 'FLASH_INIT',
	0x06: 'WRITE_BEGIN',
	0x07: 'WRITE_DATA',
	0x08: 'WRITE_COMMIT',
	0x09: 'READ_BEGIN',
	0x0A: 'READ_DATA',
	0x0B: 'CR_TRIM_WRITE',
	0x0C: 'QUIT',
	0x0D: 'RESET_RUN',
	0x0E: 'GET_STATE',
	0x0F: 'WRITE_SECURE',
	0x10: 'SEND_BREAK',
	0x11: 'DISCONNECT',
	0x12: 'ABORT',
	0x13: 'SET_CHIP',
	0x14: 'GET_POWER'
};

/** 对应固件 GET_POWER 的电压分级（测量位置为开关后的 5V_OUT，不是 MCU 引脚） */
export const PowerGrade = {
	Off: 0,
	Normal: 1,
	Drop: 2,
	Warning: 3,
	Severe: 4,
	UnderVoltage: 5,
	OverVoltage: 6,
	AdcError: 7
} as const;
export type PowerGrade = (typeof PowerGrade)[keyof typeof PowerGrade];

/** 按 mV 计算电压分级（与固件 pwr_grade / 官方 PowerGrade::from_mv 完全一致；0xFFFF 优先判为 ADC 故障） */
export function powerGradeFromMv(mv: number): PowerGrade {
	if (mv === 0xFFFF) {
		return PowerGrade.AdcError;
	}
	if (mv <= 500) {
		return PowerGrade.Off;
	}
	if (mv < 3500) {
		return PowerGrade.UnderVoltage;
	}
	if (mv < 3800) {
		return PowerGrade.Severe;
	}
	if (mv < 4200) {
		return PowerGrade.Warning;
	}
	if (mv < 4500) {
		return PowerGrade.Drop;
	}
	if (mv <= 5500) {
		return PowerGrade.Normal;
	}
	return PowerGrade.OverVoltage;
}

export function powerGradeLabel(grade: PowerGrade): string {
	switch (grade) {
		case PowerGrade.Off:
			return '已断电';
		case PowerGrade.Normal:
			return '正常';
		case PowerGrade.Drop:
			return '轻微压降';
		case PowerGrade.Warning:
			return '欠压警告';
		case PowerGrade.Severe:
			return '严重欠压';
		case PowerGrade.UnderVoltage:
			return '低于保护下限';
		case PowerGrade.OverVoltage:
			return '过压';
		case PowerGrade.AdcError:
			return 'ADC 故障';
	}
}

export interface PowerStatus {
	grade: PowerGrade;
	mv: number;
	/** 最近一次擦除末帧等待期间的极值（min–max，mV）；无记录（max=0）时为 undefined */
	eraseRange?: [number, number];
}

export function formatPowerStatus(status: PowerStatus): string {
	const label = powerGradeLabel(status.grade);
	let text = `5V_OUT: ${label}`;
	if (status.grade !== PowerGrade.AdcError) {
		text += ` (${status.mv} mV)`;
	}
	if (status.eraseRange) {
		text += `，最近擦除 ${status.eraseRange[0]}–${status.eraseRange[1]} mV`;
	}
	return text;
}

/** DAP 传输抽象：发送一个请求包（首字节为命令 ID），返回响应包 */
export interface DapTransport {
	/** 发送一个 DAP 请求包并等待响应（timeoutMs 毫秒） */
	dapTransfer(request: Buffer, timeoutMs: number): Promise<Buffer>;
	/** 吸收超时后迟到的响应；无数据返回 undefined（默认无 drain 视为无残留包，与官方默认实现一致） */
	drain?(timeoutMs: number): Promise<Buffer | undefined>;
	/** 本次传输是否已失步/断开，禁止继续向同一会话发送命令或 drain（需重新连接） */
	requiresReconnect?(): boolean;
}

/**
 * 发送一条 vendor 命令，返回 STATUS 之后的 DATA。
 * 铁律（协议 §2、官方 vendor.rs）：
 * - 仅 PING、GET_STATE 可在 Transport 错误（不含 Timeout）且迟到响应排干净、通道未失步时重试一次；
 * - 超时、设备状态码错误、严重欠压、取消一律不自动重发（响应丢失不代表设备没执行）；
 * - 超时/传输错误后先 drain 吸收迟到响应；drain 报错或连续 3 包仍排空不了则直接返回原错误，不再发请求。
 */
export async function transact(transport: DapTransport, cmd: number, payload: Buffer, expectLen: number | undefined, timeoutMs: number): Promise<Buffer> {
	if (payload.length > MAX_PAYLOAD) {
		throw ProgError.badParam(`vendor payload ${payload.length} > ${MAX_PAYLOAD} bytes`);
	}

	const request = Buffer.concat([Buffer.from([ID_DAP_VENDOR0, cmd, payload.length & 0xFF, payload.length >> 8]), payload]);

	let retried = false;
	for (;;) {
		try {
			return await tryOnce(transport, request, expectLen, timeoutMs);
		} catch (caught) {
			const error = caught instanceof ProgError ? caught : ProgError.transport(String(caught), WRITE_UNKNOWN_RESULT_CMDS.has(cmd));
			if (error.kind !== 'timeout' && error.kind !== 'transport') {
				// 固件已明确回包（设备状态/安全锁/低压确认/取消），串行队列同步，直接抛出
				throw error;
			}

			// Timeout / Transport：先按传输层能力吸收迟到响应；失步通道不能 drain 也不能重发
			if (transport.requiresReconnect?.()) {
				throw error;
			}
			const drained = await drainLate(transport);
			const mayRetry = !retried && (cmd === CMD_PING || cmd === CMD_GET_STATE) && error.kind === 'transport';
			if (!drained || !mayRetry) {
				throw error;
			}
			retried = true;
		}
	}
}

/**
 * 吸收超时/传输错误后可能迟到的响应。
 * 返回 true = 遇到一次空读确认队列已无积压（或无 drain 能力的简单 mock）；false = 报错或连吸 3 包仍不知是否清空。
 */
async function drainLate(transport: DapTransport): Promise<boolean> {
	if (!transport.drain) {
		return true;
	}
	for (let i = 0; i < 3; i++) {
		try {
			const bytes = await transport.drain(300);
			if (!bytes || bytes.length === 0) {
				return true;
			}
		} catch {
			return false;
		}
	}
	return false; // 连续三包后仍不知队列是否清空，不再发请求
}

async function tryOnce(transport: DapTransport, request: Buffer, expectLen: number | undefined, timeoutMs: number): Promise<Buffer> {
	const id = request[1];
	const cmdLabel = CMD_NAMES[id] ?? `VENDOR`;
	const hexId = id.toString(16).toUpperCase().padStart(2, '0');
	const preserveUnknownWrite = WRITE_UNKNOWN_RESULT_CMDS.has(id);
	const warning = preserveUnknownWrite ? '擦写结果未知，未重发。' : '';

	let response: Buffer;
	try {
		response = await transport.dapTransfer(request, timeoutMs);
	} catch (caught) {
		if (caught instanceof ProgError && caught.kind !== 'transport') {
			throw caught; // timeout（含 preserveScene）、cancelled 等原样抛出
		}
		const reason = caught instanceof Error ? caught.message : String(caught);
		const baseReason = reason.replace(/^传输错误：/, '');
		throw ProgError.transport(
			`${cmdLabel} (0x${hexId}): ${warning}${baseReason}`,
			preserveUnknownWrite || (caught instanceof ProgError && caught.preserveScene)
		);
	}

	if (response.length < 2) {
		throw ProgError.transport(`${cmdLabel} (0x${hexId}): ${warning}响应过短（${response.length} 字节）`, preserveUnknownWrite);
	}
	if (response[0] !== ID_DAP_VENDOR0) {
		throw ProgError.transport(
			`${cmdLabel} (0x${hexId}): ${warning}响应首字节 0x${response[0].toString(16).toUpperCase().padStart(2, '0')} ≠ 0x80`,
			preserveUnknownWrite
		);
	}

	const status = response[1];
	if (status === StatusCode.SECURITY_LOCKED) {
		throw ProgError.securityLocked();
	}
	if (status === StatusCode.ABORTED) {
		throw ProgError.cancelled();
	}
	if (status === StatusCode.PWR_CONFIRM) {
		// 唯一允许确认后提交的拒绝：必须有落在严重欠压区间（3500–3799 mV）的合法 2B 读数，绝不猜测补零短包
		if (response.length >= 4) {
			const mv = response[2] | (response[3] << 8);
			if (powerGradeFromMv(mv) === PowerGrade.Severe) {
				throw ProgError.lowVoltage(mv);
			}
		}
		throw ProgError.transport(`${cmdLabel}: ${warning}严重欠压响应缺失或电压无效（非 3500–3799 mV）`, preserveUnknownWrite);
	}
	if (status !== StatusCode.OK) {
		throw ProgError.deviceStatus(status);
	}

	const data = response.subarray(2);
	if (expectLen !== undefined) {
		if (data.length < expectLen) {
			throw ProgError.transport(`${cmdLabel}: ${warning}响应数据 ${data.length} < 期望 ${expectLen}`, preserveUnknownWrite);
		}
		// 真机 HID 报告恒为 64B 补零，故按期望语义长度截取前 N 字节（与官方 expect_len 截断一致）
		return Buffer.from(data.subarray(0, expectLen));
	}

	let end = data.length;
	while (end > 0 && data[end - 1] === 0) {
		end--;
	}
	return Buffer.from(data.subarray(0, end));
}
