// 烧录流程状态机：对齐官方 F2MC-8FX-Programmer v0.3.0 hmi/crates/f2mc-core/src/flow.rs。
// 完整流程：PING → 擦前只读备份 CR 校准（未锁片，预初始化进 RW 只读）→ 冷启动回 62500 → 电压预检 →
// 单次整片 ERASE → FLASH_INIT(0x02,0x7C) → 从本片备份恢复擦空校准字节并复验（锁片做自洽检查） →
// 分块 WRITE(≤512B，逐块 commit 前检查取消) → READ 逐字节校验(跳过 0xFFBB/BC/BD) → 校准只读复验 →
// [WRITE_SECURE + QUIT] → [RESET_RUN]

import type { ChipDef } from './chipdef';
import { ProgError, StatusCode } from './errors';
import type { HexImage } from './hexfile';
import { CR_NVR_ADDRS, CR_RAM_ADDRS, FLASH_INIT_XX, FLASH_INIT_YY, VERIFY_SKIP } from './new8fx';
import { F2mcLinkClient, formatPowerStatus, PowerGrade, READ_BLOCK_MAX, WRITE_BLOCK_MAX } from './proto';
import { Readout } from './readout';

export type FlowStage = 'ping' | 'enterPgm' | 'erase' | 'flashInit' | 'crTrim' | 'write' | 'verify' | 'read' | 'secure' | 'resetRun' | 'done';

export const STAGE_LABELS: Record<FlowStage, string> = {
	ping: '连接握手',
	enterPgm: '进入编程模式',
	erase: '擦除',
	flashInit: '初始化',
	crTrim: 'CR 校准检查',
	write: '写入',
	verify: '校验',
	read: '读取',
	secure: '写入安全位',
	resetRun: '复位运行',
	done: '完成'
};

export interface FlowOptions {
	/** 烧录后写 0xFFFC 安全位 */
	writeSecure: boolean;
	/** 烧录完成后复位运行 */
	resetAfter: boolean;
	/**
	 * 严重欠压确认回调：仅当固件明确回 0x0D（本条尚未发 L2）或 GET_POWER 预检为严重欠压时调用。
	 * 只有显式 resolve(true) 才授权；resolve(false)、取消令牌置位均视为拒绝。
	 * 未提供此回调（无人值守调用）时一律不确认，直接返回 lowVoltage 错误。
	 */
	confirmLowVoltage?: (mv: number) => Promise<boolean>;
}

export type FlowEvent =
	| { type: 'stage'; stage: FlowStage }
	| { type: 'progress'; stage: FlowStage; done: number; total: number }
	| { type: 'log'; message: string }
	| { type: 'warn'; message: string };

export interface FlowReport {
	bytesWritten: number;
	bytesVerified: number;
	crTrimFixed: number;
	/** 本次流程是否执行过自动解锁（整片擦除） */
	unlocked: boolean;
	elapsedSecs: number;
}

/** 取消令牌：置 cancelled=true 后流程在安全检查点抛 cancelled；HID 传输层仅对 ENTER_PGM/RESET_RUN/SET_POWER 发带外 ABORT */
export interface CancelToken {
	cancelled: boolean;
}

function sleep(ms: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, ms));
}

function checkCancel(cancel: CancelToken): void {
	if (cancel.cancelled) {
		throw ProgError.cancelled();
	}
}

/**
 * 任务级严重欠压写授权（对齐官方 flow.rs 的 WritePermit）：
 * 只存在于一次顶层任务中，任务结束即销毁，绝不随连接、RW 会话或下一次任务复用。
 */
export class WritePermit {
	private approved = false;

	public constructor(private readonly confirmCallback?: (mv: number) => Promise<boolean>) {}

	/** 仅供流程内判断当前是否已获授权（只读） */
	public get isApproved(): boolean {
		return this.approved;
	}

	/** 请求用户确认本次任务的严重欠压授权：显式同意后才置 approved=true，之后本任务内逐条附 0xA5 */
	public async confirm(mv: number, onEvent: (event: FlowEvent) => void, cancel: CancelToken): Promise<void> {
		checkCancel(cancel);
		if (this.approved) {
			return;
		}
		if (!this.confirmCallback) {
			// 无人值守/无回调通道：不能代为确认（官方 CLI 语义），返回 lowVoltage 拒绝
			throw ProgError.lowVoltage(mv);
		}
		let timer: ReturnType<typeof setInterval> | undefined;
		let approved: boolean;
		try {
			approved = await Promise.race([
				this.confirmCallback(mv),
				new Promise<boolean>(resolve => {
					timer = setInterval(() => {
						if (cancel.cancelled) {
							resolve(false);
						}
					}, 100);
				})
			]);
		} finally {
			if (timer) {
				clearInterval(timer);
			}
		}
		checkCancel(cancel);
		if (!approved) {
			// 用户点取消、按 Esc 或关闭弹窗：不发出待确认的擦写
			throw ProgError.cancelled();
		}
		onEvent({ type: 'warn', message: `已确认严重欠压（${mv} mV），仅本次任务允许继续擦写` });
		checkCancel(cancel);
		this.approved = true;
	}

	/**
	 * 提交一条擦写命令：首次以当前 approved 状态执行；若收到固件明确回包 0x0D（LowVoltage）且尚未授权，
	 * 弹窗确认后仅重发这一条被拒命令并附 0xA5。其它任何错误（0x0C、超时、其它状态码）原样抛出绝不确认重发。
	 * 注意：此处刻意不前置 checkCancel（对齐官方 flow.rs），否则物理擦除期间点击取消会在擦后恢复 CR 校准写回时
	 * 被提前拦截，把芯片留在校准空白态；非延后取消点由调用方在 submit 前显式 checkCancel。
	 */
	public async submit(command: (allow: boolean) => Promise<void>, onEvent: (event: FlowEvent) => void, cancel: CancelToken): Promise<void> {
		try {
			return await command(this.approved);
		} catch (error) {
			if (error instanceof ProgError && error.kind === 'lowVoltage' && !this.approved) {
				if (typeof error.mv !== 'number') {
					throw error;
				}
				await this.confirm(error.mv, onEvent, cancel);
				// 放在 catch 内直接 return：重提交若仍失败（例如压降变 PWR_FAULT），立即向外抛错，绝不二次循环确认
				return command(true);
			}
			throw error;
		}
	}
}

async function pingAndLog(client: F2mcLinkClient, onEvent: (event: FlowEvent) => void): Promise<void> {
	onEvent({ type: 'stage', stage: 'ping' });
	const id = await client.ping();
	onEvent({ type: 'log', message: `PING: ${id}，固件版本 v${client.fwVersion?.join('.') ?? '?'}` });
}

/** 完整烧录流程（擦除 + 写入 + 校验） */
export async function program(
	client: F2mcLinkClient,
	image: HexImage,
	opts: FlowOptions,
	onEvent: (event: FlowEvent) => void,
	cancel: CancelToken
): Promise<FlowReport> {
	const t0 = Date.now();
	const report: FlowReport = { bytesWritten: 0, bytesVerified: 0, crTrimFixed: 0, unlocked: false, elapsedSecs: 0 };
	const permit = new WritePermit(opts.confirmLowVoltage);
	const total = image.segments.reduce((sum, segment) => sum + segment.data.length, 0);

	await pingAndLog(client, onEvent);
	checkCancel(cancel);

	// 到达 SYNCED/单次擦除/CR 校准保护（含擦前校准备份、二次冷启动与电压预检）
	const trim = await eraseChecked(client, onEvent, cancel, report, permit);

	// 写入（分块 ≤512B）
	onEvent({ type: 'stage', stage: 'write' });
	checkCancel(cancel);
	let done = 0;
	for (const segment of image.segments) {
		let offset = 0;
		while (offset < segment.data.length) {
			const count = Math.min(segment.data.length - offset, WRITE_BLOCK_MAX);
			const addr = segment.start + offset;
			await client.stageWrite(addr, segment.data.subarray(offset, offset + count));
			checkCancel(cancel); // 数据还在编程器缓存，尚未提交目标（此处取消最安全）
			await permit.submit(allow => client.commitWrite(allow), onEvent, cancel);
			offset += count;
			done += count;
			onEvent({ type: 'progress', stage: 'write', done, total });
			checkCancel(cancel);
		}
	}
	report.bytesWritten = done;

	// 校验（读回比对，跳过 0xFFBB/BC/BD）
	onEvent({ type: 'stage', stage: 'verify' });
	report.bytesVerified = await verifyImage(client, image, total, onEvent, cancel);

	// 结束后只读复验 CR 校准一致性（不再向 NVR 写回）
	await verifyTrim(client, trim);

	if (opts.writeSecure) {
		onEvent({ type: 'stage', stage: 'secure' });
		checkCancel(cancel);
		await permit.submit(allow => client.secureWithPermission(allow), onEvent, cancel);
		await client.quit();
		onEvent({ type: 'log', message: '已设置 Flash 读保护（0xFFFC=0x01），已发送 QUIT' });
	}

	if (opts.resetAfter) {
		onEvent({ type: 'stage', stage: 'resetRun' });
		checkCancel(cancel);
		await resetRunGraceful(client, onEvent);
	} else if (opts.writeSecure) {
		onEvent({ type: 'log', message: '读保护已生效，读写会话已结束，未执行复位' });
	} else {
		onEvent({ type: 'log', message: '保持编程模式：可在同一打开会话内连续执行烧录/校验/读取' });
	}

	onEvent({ type: 'stage', stage: 'done' });
	report.elapsedSecs = (Date.now() - t0) / 1000;
	return report;
}

/**
 * 仅整片擦除（对齐官方 erase_only：同样走 erase_checked 保护流程）：
 * 清除用户程序与解锁安全锁，同时保留/恢复本片出厂 CR 校准并复验；锁片无法预读备份时只做擦后自洽检查。
 */
export async function eraseChip(
	client: F2mcLinkClient,
	onEvent: (event: FlowEvent) => void,
	cancel: CancelToken,
	confirmLowVoltage?: (mv: number) => Promise<boolean>
): Promise<void> {
	const permit = new WritePermit(confirmLowVoltage);
	await pingAndLog(client, onEvent);
	checkCancel(cancel);

	const report: FlowReport = { bytesWritten: 0, bytesVerified: 0, crTrimFixed: 0, unlocked: false, elapsedSecs: 0 };
	await eraseChecked(client, onEvent, cancel, report, permit);
	onEvent({ type: 'stage', stage: 'done' });
}

/**
 * 破坏性恢复（对齐官方 v0.3.0 flow.rs recover）：
 * 单次整擦（含校准备份恢复/自洽检查）后，再做一次独立冷启动 ENTER_PGM + FLASH_INIT + verifyTrim 复验（不再擦除）。
 * 注意：会清空用户程序且不恢复用户程序，仅验证链路握手、初始化与校准自洽。
 */
export async function recover(
	client: F2mcLinkClient,
	onEvent: (event: FlowEvent) => void,
	cancel: CancelToken,
	confirmLowVoltage?: (mv: number) => Promise<boolean>
): Promise<FlowReport> {
	const t0 = Date.now();
	await pingAndLog(client, onEvent);
	checkCancel(cancel);

	const report: FlowReport = { bytesWritten: 0, bytesVerified: 0, crTrimFixed: 0, unlocked: false, elapsedSecs: 0 };
	const permit = new WritePermit(confirmLowVoltage);
	const trim = await eraseChecked(client, onEvent, cancel, report, permit);

	onEvent({ type: 'log', message: '整片擦除已应答，断电重进复验（不再擦除）' });
	onEvent({ type: 'stage', stage: 'enterPgm' });
	const disabled: RetryBudget = { available: false };
	await entryEnter(client, disabled, onEvent, cancel);

	onEvent({ type: 'stage', stage: 'flashInit' });
	await client.flashInit(FLASH_INIT_XX, FLASH_INIT_YY);
	await verifyTrim(client, trim);
	checkCancel(cancel);
	onEvent({ type: 'log', message: '恢复复验通过：冷启动握手、初始化和校准读回正常（用户程序未恢复）' });

	onEvent({ type: 'stage', stage: 'done' });
	report.elapsedSecs = (Date.now() - t0) / 1000;
	return report;
}

/**
 * 仅校验（不擦除）：ENTER_PGM → FLASH_INIT（或复用干净 RW 会话）→ READ 逐字节比对（跳过 0xFFBB/BC/BD）。
 * 安全规则：目标已加安全锁时遇到 securityLocked 直接停止上报，绝不自动整片擦除解锁（通信协议约定 §7）。
 * @returns 实际比对的数据字节数（含被跳过但计入进度的 3 字节口径，与 program 一致）
 */
export async function verifyOnly(client: F2mcLinkClient, image: HexImage, onEvent: (event: FlowEvent) => void, cancel: CancelToken): Promise<number> {
	await pingAndLog(client, onEvent);
	onEvent({ type: 'log', message: '仅校验模式：不会擦除或写入目标；目标加锁时将直接停止' });
	checkCancel(cancel);

	onEvent({ type: 'stage', stage: 'enterPgm' });
	await sessionBeginRw(client, onEvent, cancel);

	onEvent({ type: 'stage', stage: 'verify' });
	const total = image.segments.reduce((sum, segment) => sum + segment.data.length, 0);
	const verified = await verifyImage(client, image, total, onEvent, cancel);
	onEvent({ type: 'log', message: '仅校验通过（未擦除）。同一打开会话内保持读写模式，可继续下一步操作' });
	onEvent({ type: 'stage', stage: 'done' });
	return verified;
}

/** 按所选型号真实 RC 区间读取全部 Flash（不读段间空洞），不擦除、遇安全锁即停 */
export async function readFlash(client: F2mcLinkClient, chip: ChipDef, onEvent: (event: FlowEvent) => void, cancel: CancelToken): Promise<Readout> {
	const segments = await readRanges(client, chip.ranges, onEvent, cancel);
	return new Readout(segments.map(s => [s.start, s.data] as const));
}

/** 读取指定单段地址区间 [start, start+len)，范围越界在发帧前本地拒绝 */
export async function readOut(client: F2mcLinkClient, start: number, len: number, onEvent: (event: FlowEvent) => void, cancel: CancelToken): Promise<Buffer> {
	if (!Number.isInteger(start) || !Number.isInteger(len) || start < 0 || start > 0xFFFF || len <= 0 || len > 0x10000 - start) {
		throw ProgError.badParam('读取范围无效');
	}
	const segments = await readRanges(client, [[start, start + len - 1]], onEvent, cancel);
	return segments[0].data;
}

/**
 * 到达 RW_MODE 的只读会话入口（官方 session_begin_rw）：
 * 仅当 GET_STATE 为 state===3(RW_MODE) 且 last_err===0 时复用当前会话；否则冷启动 ENTER_PGM + FLASH_INIT。
 * 注意不能用 QUIT 后的 SYNCED 当握手有效；遇安全锁由 ENTER_PGM 返回 securityLocked 直接向上抛。
 */
async function sessionBeginRw(client: F2mcLinkClient, onEvent: (event: FlowEvent) => void, cancel: CancelToken): Promise<void> {
	const [state, lastErr] = await client.getState();
	if (state === 3 && lastErr === 0) {
		onEvent({ type: 'log', message: '编程器已在无错误的读写模式，直接复用会话' });
		return;
	}
	const budget: RetryBudget = { available: true };
	await entryEnter(client, budget, onEvent, cancel);
	checkCancel(cancel);
	onEvent({ type: 'stage', stage: 'flashInit' });
	await client.flashInit(FLASH_INIT_XX, FLASH_INIT_YY);
	checkCancel(cancel);
}

/** 按给定闭区间列表分段读取（段间空洞不读取），共享一次会话与累计进度 */
async function readRanges(
	client: F2mcLinkClient,
	ranges: ReadonlyArray<readonly [number, number]>,
	onEvent: (event: FlowEvent) => void,
	cancel: CancelToken
): Promise<Array<{ start: number; data: Buffer }>> {
	const total = ranges.reduce((sum, [s, e]) => sum + (e - s + 1), 0);
	if (total <= 0) {
		throw ProgError.badParam('读取范围为空');
	}
	checkCancel(cancel);
	await pingAndLog(client, onEvent);
	checkCancel(cancel);

	onEvent({ type: 'stage', stage: 'enterPgm' });
	await sessionBeginRw(client, onEvent, cancel);

	onEvent({ type: 'stage', stage: 'read' });
	let done = 0;
	const out: Array<{ start: number; data: Buffer }> = [];
	for (const [start, end] of ranges) {
		const len = end - start + 1;
		const chunks: Buffer[] = [];
		let got = 0;
		while (got < len) {
			checkCancel(cancel);
			const n = Math.min(len - got, READ_BLOCK_MAX);
			chunks.push(await client.readBlock(start + got, n));
			got += n;
			done += n;
			onEvent({ type: 'progress', stage: 'read', done, total });
		}
		out.push({ start, data: Buffer.concat(chunks) });
	}
	checkCancel(cancel);
	onEvent({ type: 'log', message: '读取完成（未擦除）。同一打开会话内保持读写模式，可继续下一步操作' });
	onEvent({ type: 'stage', stage: 'done' });
	return out;
}

/** 镜像读回比对（跳过 0xFFBB/BC/BD 三个 CR 校准字节），返回校验字节数 */
async function verifyImage(client: F2mcLinkClient, image: HexImage, total: number, onEvent: (event: FlowEvent) => void, cancel: CancelToken): Promise<number> {
	let verified = 0;
	for (const segment of image.segments) {
		let offset = 0;
		while (offset < segment.data.length) {
			checkCancel(cancel);
			const count = Math.min(segment.data.length - offset, READ_BLOCK_MAX);
			const addr = segment.start + offset;
			const read = await client.readBlock(addr, count);
			for (let i = 0; i < count; i++) {
				const absolute = addr + i;
				if (VERIFY_SKIP.includes(absolute)) {
					continue;
				}
				const want = segment.data[offset + i];
				const got = read[i];
				if (want !== got) {
					throw ProgError.verifyMismatch(absolute, want, got);
				}
			}
			offset += count;
			verified += count;
			onEvent({ type: 'progress', stage: 'verify', done: verified, total });
			checkCancel(cancel);
		}
	}
	return verified;
}

type TrimTriple = [number, number, number];

interface TrimPair {
	flash: TrimTriple;
	regs: TrimTriple;
}

/** 冷启动进入预算（available=true 表示本任务阶段尚有一次超时冷重试机会） */
interface RetryBudget {
	available: boolean;
}

function isTargetTimeout(error: unknown): boolean {
	return error instanceof ProgError && error.kind === 'deviceStatus' && error.status === StatusCode.TIMEOUT;
}

/**
 * 冷启动进入与 EntryRetry 规则（官方 flow.rs EntryRetry）：
 * - 只有固件明确回包 deviceStatus(TIMEOUT)（能确认上条命令已结束）且本次 enterPgm 耗时 ≥10s，才允许重进一次；
 * - USB 等待超时（固件可能仍在执行）绝不重进；重进前先 GET_POWER 确认目标已断电（grade===Off），防外部回灌；
 * - 预算对象 budget 在 eraseChecked 的两次冷启动间共享，一旦用过一次重试即置 available=false。
 */
async function entryEnter(client: F2mcLinkClient, budget: RetryBudget, onEvent: (event: FlowEvent) => void, cancel: CancelToken): Promise<void> {
	checkCancel(cancel);
	const t0 = Date.now();
	let firstErr: unknown;
	try {
		await client.enterPgm();
		return;
	} catch (error) {
		firstErr = error;
	}
	const waitedMs = Date.now() - t0;

	if (budget.available && isTargetTimeout(firstErr) && waitedMs >= 10_000) {
		budget.available = false;
		checkCancel(cancel);
		onEvent({ type: 'warn', message: '进入编程模式超时，确认目标断电后自动冷启动重进一次（重进不擦除）' });
		await sleep(300);
		checkCancel(cancel);
		await checkRetryPower(client);
		checkCancel(cancel);
		try {
			await client.enterPgm();
			return;
		} catch (retryErr) {
			throw mapEnterError(retryErr, onEvent);
		}
	}

	throw mapEnterError(firstErr, onEvent);
}

async function checkRetryPower(client: F2mcLinkClient): Promise<void> {
	if (!client.supportsPowerStatus()) {
		throw ProgError.transport('进入编程模式超时，旧固件不支持 GET_POWER，无法确认断电状态，未自动重试');
	}
	const power = await client.getPower();
	if (power.grade !== PowerGrade.Off) {
		throw ProgError.transport(`无法确认目标已断电（${formatPowerStatus(power)}），请检查外部供电/回灌路径，未自动重试`);
	}
}

function mapEnterError(error: unknown, onEvent: (event: FlowEvent) => void): ProgError {
	if (isTargetTimeout(error)) {
		return ProgError.transport('进入编程模式超时：请断开目标外部供电与回灌路径，检查放电、DBG 接线和编程器日志');
	}
	if (error instanceof ProgError && error.kind === 'timeout') {
		return ProgError.transport('USB 等待进入编程模式超时，未再发送新命令。请确认目标不忙后重新连接编程器，勿拔 USB', true);
	}
	if (error instanceof ProgError && error.kind === 'deviceStatus' && error.status === StatusCode.PWR_FAULT) {
		onEvent({ type: 'warn', message: '请检查开关后 5V_OUT、目标芯片 VCC、负载/短路与 ADC 采样' });
		return error;
	}
	if (error instanceof ProgError) {
		return error;
	}
	return ProgError.transport(`进入编程模式失败：${String(error)}`, true);
}

/** 按 FFBB/BC/BD 顺序读出本片 NVR 与对应寄存器（FFBB↔0FE7, FFBC↔0FE4, FFBD↔0FE5） */
async function readTrim(client: F2mcLinkClient): Promise<TrimPair> {
	const nvr = await client.readBlock(CR_NVR_ADDRS[0], 3);
	const ramLo = await client.readBlock(CR_RAM_ADDRS[1], 2); // 0x0FE4, 0x0FE5
	const ramHi = await client.readBlock(CR_RAM_ADDRS[0], 1); // 0x0FE7
	return {
		flash: [nvr[0], nvr[1], nvr[2]],
		regs: [ramHi[0], ramLo[0], ramLo[1]]
	};
}

function fmtBytes(arr: readonly number[]): string {
	return `[${arr.map(v => v.toString(16).toUpperCase().padStart(2, '0')).join(', ')}]`;
}

/** 只读核对校准：NVR 或寄存器全 0xFF、或按 trimMask 掩码后不一致即报错停止，绝不盲写 */
async function checkedTrim(client: F2mcLinkClient): Promise<TrimTriple> {
	const { flash, regs } = await readTrim(client);
	const mask = client.trimMask;
	const allFF = (a: readonly number[]): boolean => a[0] === 0xFF && a[1] === 0xFF && a[2] === 0xFF;
	if (allFF(flash) || allFF(regs) || flash.some((v, i) => ((v ^ regs[i]) & mask) !== 0)) {
		throw ProgError.transport(`CR 校准为空或不一致：NVR=${fmtBytes(flash)} 寄存器=${fmtBytes(regs)}，停止并保留现场`);
	}
	return [flash[0], flash[1], flash[2]];
}

/** 只读复验 CR 校准与预期备份一致（按 trimMask 掩码） */
async function verifyTrim(client: F2mcLinkClient, expected: TrimTriple): Promise<void> {
	const got = await checkedTrim(client);
	const mask = client.trimMask;
	if (got.some((v, i) => ((v ^ expected[i]) & mask) !== 0)) {
		throw ProgError.transport(`CR 校准复验失败：预期=${fmtBytes(expected)} 读回=${fmtBytes(got)}，禁止继续擦写`);
	}
}

/**
 * 擦除与校准保护核心（对齐官方 v0.3.0 flow.rs 的 erase_checked）：
 * - 未锁片：先 ENTER_PGM + FLASH_INIT 只读核对并备份本片 NVR 校准 → 二次冷启动回 62500 → 电压预检 → 只整擦一次；
 * - 锁片：不能擦前备份，整擦解锁（这一次擦除已算数）后冷启动重进只做校准自洽检查；
 * - 擦后：寄存器或 NVR 与备份非空冲突即停止且不覆盖；只对擦成 0xFF 的字节用本片擦前备份原值经普通写路径恢复并复验；
 * - 擦除启动后到同轮校准恢复/检查完成前不响应中途取消（避免把芯片留在 NVR 校准空白的半擦除状态）。
 */
async function eraseChecked(
	client: F2mcLinkClient,
	onEvent: (event: FlowEvent) => void,
	cancel: CancelToken,
	report: FlowReport,
	permit: WritePermit
): Promise<TrimTriple> {
	onEvent({ type: 'stage', stage: 'enterPgm' });
	const budget: RetryBudget = { available: true };
	let lockedAtEntry = false;
	try {
		await entryEnter(client, budget, onEvent, cancel);
	} catch (error) {
		if (!(error instanceof ProgError && error.kind === 'securityLocked')) {
			throw error;
		}
		onEvent({ type: 'warn', message: '目标已加安全锁，无法预读备份校准；整片擦除解锁后只能检查校准自洽性' });
		lockedAtEntry = true;
	}

	let backup: TrimTriple | undefined;
	if (!lockedAtEntry) {
		// 仅首次冷进入允许按锁片分支处理；后续预读或二次冷启动若异常报锁，直接中止，绝不丢弃备份盲擦
		checkCancel(cancel);
		onEvent({ type: 'log', message: '只读备份本片 CR 校准，请勿更换目标或断电' });
		await client.flashInit(FLASH_INIT_XX, FLASH_INIT_YY);
		const saved = await checkedTrim(client);
		onEvent({ type: 'log', message: `擦前 FFBB/BC/BD=${fmtBytes(saved)}，冷启动回到 62500 进行整片擦除` });
		await entryEnter(client, budget, onEvent, cancel);
		backup = saved;
	}

	// 最后一次冷启动后、提交擦除前查询 5V_OUT（仅固件 >=v0.3.0 支持）；确认前不发 ERASE
	checkCancel(cancel);
	if (client.supportsPowerStatus()) {
		const power = await client.getPower();
		onEvent({ type: 'log', message: formatPowerStatus(power) });
		switch (power.grade) {
			case PowerGrade.Severe:
				await permit.confirm(power.mv, onEvent, cancel);
				break;
			case PowerGrade.Normal:
			case PowerGrade.Drop:
			case PowerGrade.Warning:
				break;
			default: {
				onEvent({ type: 'warn', message: `擦除前目标电压不满足擦写窗口：${formatPowerStatus(power)}，已关闭输出并停止` });
				let preserveScene = false;
				try {
					await client.setPower(false);
				} catch (powerOffError) {
					// 关断失败不掩盖原始电源故障，但若关断本身超时/失步则须标记 preserveScene 禁止后续收尾发包
					preserveScene = !(powerOffError instanceof ProgError) || powerOffError.preserveScene || powerOffError.kind === 'transport';
				}
				const base = ProgError.deviceStatus(StatusCode.PWR_FAULT);
				throw new ProgError('deviceStatus', base.message, StatusCode.PWR_FAULT, { preserveScene });
			}
		}
	}

	onEvent({ type: 'stage', stage: 'erase' });
	await eraseWithRecovery(client, 0, onEvent, cancel, permit);
	// 此处刻意不 checkCancel：先完成校准恢复与复验，避免取消后把芯片留在校准被擦空的状态

	if (backup === undefined) {
		report.unlocked = true;
		onEvent({ type: 'log', message: '整片擦除解锁已完成（本次任务不再二次擦除），重新冷启动进入编程模式' });
		const disabled: RetryBudget = { available: false };
		await entryEnter(client, disabled, onEvent, cancel);
	}

	onEvent({ type: 'stage', stage: 'flashInit' });
	await client.flashInit(FLASH_INIT_XX, FLASH_INIT_YY);
	onEvent({ type: 'stage', stage: 'crTrim' });

	if (backup !== undefined) {
		const saved = backup;
		const { flash, regs } = await readTrim(client);
		const mask = client.trimMask;
		const mismatch = (v: number, ref: number): boolean => ((v ^ ref) & mask) !== 0;
		for (let i = 0; i < 3; i++) {
			if (mismatch(regs[i], saved[i]) || (flash[i] !== 0xFF && mismatch(flash[i], saved[i]))) {
				throw ProgError.transport(`擦后校准冲突：备份=${fmtBytes(saved)} NVR=${fmtBytes(flash)} 寄存器=${fmtBytes(regs)}，未覆盖任何校准字节，已停止`);
			}
		}
		for (let i = 0; i < 3; i++) {
			if (flash[i] === 0xFF && saved[i] !== 0xFF) {
				onEvent({
					type: 'warn',
					message: `从本片擦前备份恢复 0x${CR_NVR_ADDRS[i].toString(16).toUpperCase()}（原校准值 0x${saved[i].toString(16).toUpperCase().padStart(2, '0')}）`
				});
				await client.stageWrite(CR_NVR_ADDRS[i], Buffer.from([saved[i]]));
				await permit.submit(allow => client.commitWrite(allow), onEvent, cancel);
				report.crTrimFixed++;
			}
		}
		await verifyTrim(client, saved);
		checkCancel(cancel);
		return saved;
	}

	const trim = await checkedTrim(client);
	checkCancel(cancel);
	return trim;
}

/**
 * 单次整片擦除与超时纪律（官方 flow.rs erase_with_recovery）：
 * 物理擦除只能启动一次，期间取消延后；超时结果未知，不重发、不轮询同一队列的 GET_STATE。
 */
async function eraseWithRecovery(
	client: F2mcLinkClient,
	addr: number,
	onEvent: (event: FlowEvent) => void,
	cancel: CancelToken,
	permit: WritePermit
): Promise<void> {
	onEvent({ type: 'warn', message: '物理擦除只能启动一次，期间取消将延后生效，请勿断电或拔 USB' });
	checkCancel(cancel);
	try {
		await permit.submit(allow => client.eraseWithPermission(addr, allow), onEvent, cancel);
	} catch (error) {
		if (error instanceof ProgError && error.kind === 'deviceStatus' && error.status === StatusCode.TIMEOUT) {
			throw ProgError.transport('擦除 ACK 超时（固件等待上限 60 s），结果未知，未重发。请保持接线与供电、勿拔 USB，检查电压及波形', true);
		}
		if (error instanceof ProgError && error.kind === 'timeout') {
			throw ProgError.transport('USB 等待擦除响应超时，结果未知，未重发。确认目标不忙后再重新连接，勿断电或拔 USB', true);
		}
		throw error;
	}
}

/** RESET_RUN 容错：新固件经电源开关模拟复位并上报能力（原生/模拟兼容模式）；旧固件 UNSUPPORTED 时自行 SET_POWER 断电上电 */
async function resetRunGraceful(client: F2mcLinkClient, onEvent: (event: FlowEvent) => void): Promise<void> {
	try {
		const mode = await client.resetRun();
		if (mode === 'native') {
			onEvent({ type: 'log', message: '已复位运行用户程序（原生复位引脚）' });
		} else {
			onEvent({ type: 'log', message: '已复位运行用户程序（当前为兼容模式：断电+上电模拟复位）' });
		}
	} catch (error) {
		if (error instanceof ProgError && error.kind === 'deviceStatus' && error.status === StatusCode.PWR_FAULT) {
			onEvent({ type: 'warn', message: '目标电源已关闭：请检查 5V_OUT、目标 VCC、负载/短路及接线' });
			throw error;
		}
		if (!(error instanceof ProgError && error.kind === 'deviceStatus' && error.status === StatusCode.UNSUPPORTED)) {
			throw error;
		}
		onEvent({ type: 'log', message: '编程器固件过旧不支持 RESET_RUN，自动断电重启以运行用户程序' });
		await client.setPower(false);
		await sleep(300);
		try {
			await client.setPower(true);
			onEvent({ type: 'log', message: '已自动上电，目标运行用户程序' });
		} catch (powerError) {
			if (powerError instanceof ProgError && powerError.kind === 'deviceStatus' && powerError.status === StatusCode.PWR_FAULT) {
				onEvent({ type: 'warn', message: '目标电源已关闭：请检查 5V_OUT、目标 VCC、负载/短路及接线' });
			}
			throw powerError;
		}
	}
}
