// 编程器模拟器：按 v0.3.0 固件（cmd.c / pwr.c / prog_tasks.c）行为应答 L1 帧、维护状态机、
// 会话失效生命周期、NVR/CR 校准寄存器装载与分级电压模型——离线单元测试用。
// 对齐 F2MC-8FX-Programmer v0.3.0（05cfc75）固件语义；模拟器不模拟真实毫秒级物理擦除耗时，物理时序由真机验证。

import { ProgError, StatusCode } from './errors';
import { Cmd } from './proto';
import { ID_DAP_VENDOR0, MAX_PAYLOAD, powerGradeFromMv, type DapTransport } from './vendor';

/** 模拟器状态机（对应固件状态，GET_STATE 第 1 字节：0=IDLE, 1=SYNCED, 2=ERASED, 3=RW_MODE） */
export const SimState = {
	IDLE: 0,
	SYNCED: 1,
	ERASED: 2,
	RW_MODE: 3
} as const;

const CR_NVR = [0xFFBB, 0xFFBC, 0xFFBD] as const;
/** NVR 与 CR 寄存器镜像的对应顺序：FFBB↔0FE7, FFBC↔0FE4, FFBD↔0FE5 */
const CR_REG_ADDR = [0x0FE7, 0x0FE4, 0x0FE5] as const;
const SECURE_ADDR = 0xFFFC;
const WR_BUF_SIZE = 512;
const RD_BUF_SIZE = 1024;
const PWR_ADC_ERROR_MV = 0xFFFF;

interface PwrWriteOp {
	authorized: boolean;
	started: boolean;
	mv: number;
}

export class SimProgrammer implements DapTransport {
	public state: number = SimState.IDLE;
	/** 虚拟存储（Flash + NVR + 安全位）：地址 → 字节（未写入地址视为 0xFF） */
	public readonly flash = new Map<number, number>();
	/** 目标安全锁状态 */
	public locked = false;
	/** SET_CHIP 下发的型号名（固件按原样 ASCII 保存匹配系列） */
	public chipName = '';
	/** 收到的请求帧日志（断言用） */
	public readonly frameLog: Buffer[] = [];
	/** 模拟故障注入：下 N 次传输直接抛普通传输错误 */
	public failNext = 0;
	/** 模拟 USB 响应超时注入：下 N 次命令固件仍执行并产出响应，但响应迟到进入 lateResponses 队列、本次抛 timeout */
	public timeoutNext = 0;
	/** 固件版本（PING 上报；默认 v0.3.0，可设为 [0,2,0] 测旧固件兼容门控） */
	public fwVersion: [number, number, number] = [0, 3, 0];
	/** 开关后的 5V_OUT 当前采样电压（mV）；0xFFFF 表示 ADC 故障（GET_POWER 原样回 0xFFFF 与 grade 7） */
	public voltageMv = 5000;
	/** 写前/写电压预检使用的电压覆盖（用于模拟擦前电压正常但提交时压降的场景；不设则用 voltageMv） */
	public voltageMvForWrite: number | undefined = undefined;
	/** L2 发帧后/擦除结束后复测电压覆盖（模拟已触达目标后的欠压跌落 → 必须回 PWR_FAULT 而非 PWR_CONFIRM） */
	public postWriteVoltageMv: number | undefined = undefined;
	/** 擦除末帧期间采样到的最低电压覆盖（GET_POWER 的 erase_min；不设则用物理擦除后测得值） */
	public eraseSampleMinMv: number | undefined = undefined;
	/** 整片擦除是否擦除 NVR 区（真实芯片擦除影响 NVR，默认 true；可设 false 模拟校准保留场景） */
	public eraseClearsNvr = true;
	/** 目标电源开关状态（PA8 后 5V_OUT 是否有电） */
	public targetPowerOn = false;
	/** USB 是否授予 500mA 供电预算（USB 配置完成=true，挂起/撤销配置=false） */
	public usbAllowed = true;
	/** 曾发生 USB 供电授权丢失（下一条 L1 命令入口由 pwr_take_loss 消费并失效会话） */
	public powerLost = false;
	/** 物理擦除执行次数（真实发出 L2 擦除帧才计数；PWR_CONFIRM 拒绝不计数、不擦除） */
	public eraseCount = 0;
	/** 物理 L2 写执行次数（WRITE_COMMIT 真正向目标发帧才计数；PWR_CONFIRM 拒绝不计数） */
	public writeCommitCount = 0;
	/** ENTER_PGM 故障脚本：每次 ENTER_PGM 依次弹出状态码先按该结果返回（用于模拟放电/握手超时或电源故障） */
	public enterPgmScript: number[] = [];
	/** 迟到响应队列（USB timeout 后由 drain 读取） */
	public readonly lateResponses: Buffer[] = [];

	private lastErr = 0;
	private pendingLock = false;
	/** CR 寄存器当前装载的原始值（顺序 FFBB/BC/BD 对应项）；复位时从 NVR 装载，NVR 写入不立即改变寄存器 */
	private trimRegRaw = [0xFF, 0xFF, 0xFF];
	private eraseMinMv = 0;
	private eraseMaxMv = 0;
	private waddr = 0;
	private wlen = 0;
	private woff = 0;
	private wbuf: number[] = [];
	private rlen = 0;
	private roff = 0;
	private rbuf: Buffer = Buffer.alloc(0);

	protected readFlash(addr: number): number {
		return this.flash.get(addr) ?? 0xFF;
	}

	/** 读取字节：IO 区 CR 校准镜像寄存器优先（高三位按 630H 规则掩码），其余走 readFlash */
	protected readByte(addr: number): number {
		const regIdx = CR_REG_ADDR.indexOf(addr as (typeof CR_REG_ADDR)[number]);
		if (regIdx >= 0) {
			const raw = this.trimRegRaw[regIdx];
			// 630H 手册 §27.3：寄存器高 3 位读出恒零（trim_mask = 0x1F）
			return this.chipName.toUpperCase().startsWith('MB95F63') ? raw & 0x1F : raw;
		}
		return this.readFlash(addr);
	}

	/** 测试辅助：模拟 NVR 与寄存器不一致（例如寄存器残留异常值） */
	public corruptTrimRegister(nvrOrderIndex: number, rawValue: number): void {
		if (nvrOrderIndex < 0 || nvrOrderIndex >= 3) {
			throw new Error('invalid trim register index');
		}
		this.trimRegRaw[nvrOrderIndex] = rawValue & 0xFF;
	}

	/** 测试辅助：模拟 USB 挂起/去配置导致失去供电授权（立即切断目标电并请求中止） */
	public simulateUsbSuspend(): void {
		this.usbAllowed = false;
		this.targetPowerOn = false;
		this.powerLost = true;
	}

	/** 测试辅助：模拟 USB 恢复授权（只恢复 usbAllowed，不自动打开目标电源；powerLost 保留到下条命令入口消费） */
	public simulateUsbResume(): void {
		this.usbAllowed = true;
	}

	public async dapTransfer(request: Buffer, _timeoutMs: number): Promise<Buffer> {
		this.frameLog.push(Buffer.from(request));
		if (this.failNext > 0) {
			this.failNext--;
			throw new Error('injected failure');
		}
		if (request.length < 4 || request[0] !== ID_DAP_VENDOR0) {
			throw new Error('bad frame');
		}
		const cmd = request[1];
		const len = request[2] | (request[3] << 8);
		if (len > MAX_PAYLOAD || request.length < 4 + len) {
			throw new Error('bad frame len');
		}
		const payload = request.subarray(4, 4 + len);

		// 对齐 cmd_execute 入口（cmd.c:402-405）：上一条命令若发生 USB 掉电丢失授权，下条命令先消费 power_lost 并失效会话
		if (this.powerLost) {
			this.powerLost = false;
			this.pwrClearEraseRange();
			this.invalidateSession();
		}

		const resp = this.inner(cmd, payload);
		if (resp[1] === StatusCode.PWR_FAULT) {
			// cmd.c:412-417：PWR_FAULT 统一 invalidate_session + pwr_switch(false)
			this.invalidateSession();
			this.pwrSwitch(false);
			this.setErr(StatusCode.PWR_FAULT);
		}

		if (this.timeoutNext > 0) {
			// USB 超时模型：固件已经执行完命令，但响应迟到，当前 dapTransfer 抛 timeout
			this.timeoutNext--;
			this.lateResponses.push(resp);
			throw ProgError.timeout();
		}
		return resp;
	}

	public async drain(_timeoutMs: number): Promise<Buffer | undefined> {
		return this.lateResponses.shift();
	}

	private static resp(status: number, data: number[] | Buffer = []): Buffer {
		return Buffer.concat([Buffer.from([ID_DAP_VENDOR0, status]), Buffer.from(data)]);
	}

	/** cmd.c set_err：只在非 OK 时记录 g_last_error（OK 不会清除历史错误；invalidate_session 才会清零） */
	private setErr(st: number): number {
		if (st !== StatusCode.OK) {
			this.lastErr = st;
		}
		return st;
	}

	/** cmd.c invalidate_session：state→IDLE、last_error→0、四个读写长度/偏移清零 */
	private invalidateSession(): void {
		this.state = SimState.IDLE;
		this.lastErr = StatusCode.OK;
		this.wlen = 0;
		this.woff = 0;
		this.wbuf = [];
		this.rlen = 0;
		this.roff = 0;
	}

	private pwrClearEraseRange(): void {
		this.eraseMinMv = 0;
		this.eraseMaxMv = 0;
	}

	private vccMv(): number {
		return this.voltageMv;
	}

	private writeVoltage(op: PwrWriteOp, mv: number): number {
		const valid = mv >= 3500 && mv <= 5500;
		if (!valid || (mv < 3800 && op.started && !op.authorized)) {
			return StatusCode.PWR_FAULT;
		}
		if (mv >= 3800 || op.authorized) {
			return StatusCode.OK;
		}
		op.mv = mv;
		return StatusCode.PWR_CONFIRM;
	}

	private pwrCheck(): number {
		const mv = this.vccMv();
		return mv >= 3500 && mv <= 5500 ? StatusCode.OK : StatusCode.PWR_FAULT;
	}

	private pwrSwitch(on: boolean): number {
		if (!on) {
			this.targetPowerOn = false;
			return StatusCode.OK;
		}
		if (!this.usbAllowed) {
			return StatusCode.PWR_FAULT;
		}
		this.targetPowerOn = true;
		const mv = this.vccMv();
		if (mv < 3500 || mv > 5500) {
			this.targetPowerOn = false;
			return StatusCode.PWR_FAULT;
		}
		return StatusCode.OK;
	}

	/** 目标复位时装载 CR 寄存器镜像：从 NVR 重新装载，若待生效安全位存在则随断电复位生效 */
	private onTargetResetLoadNvr(): void {
		for (let i = 0; i < 3; i++) {
			this.trimRegRaw[i] = this.flash.get(CR_NVR[i]) ?? 0xFF;
		}
		if (this.pendingLock) {
			this.locked = true;
			this.pendingLock = false;
		}
	}

	/** 供子类定制物理整片擦除行为（默认清 Flash；eraseClearsNvr=false 时保留 NVR 与原厂校准区字节） */
	protected performChipErase(): void {
		if (this.eraseClearsNvr) {
			this.flash.clear();
		} else {
			const savedNvr = CR_NVR.map(addr => this.flash.get(addr));
			this.flash.clear();
			for (let i = 0; i < CR_NVR.length; i++) {
				const val = savedNvr[i];
				if (val !== undefined) {
					this.flash.set(CR_NVR[i], val);
				}
			}
		}
		this.locked = false;
	}

	private inner(cmd: number, payload: Buffer): Buffer {
		switch (cmd) {
			case Cmd.PING:
				return SimProgrammer.resp(StatusCode.OK, [...Buffer.from('F2MC-LINK', 'latin1'), this.fwVersion[0], this.fwVersion[1], this.fwVersion[2]]);

			case Cmd.GET_STATE:
				return SimProgrammer.resp(StatusCode.OK, [this.state, this.lastErr]);

			case Cmd.GET_POWER: {
				if (payload.length !== 0) {
					return SimProgrammer.resp(StatusCode.BAD_PARAM);
				}
				const mv = this.vccMv() === PWR_ADC_ERROR_MV ? 0xFFFF : this.vccMv();
				const grade = powerGradeFromMv(mv);
				const min = this.eraseMinMv;
				const max = this.eraseMaxMv;
				return SimProgrammer.resp(StatusCode.OK, [grade, mv & 0xFF, (mv >> 8) & 0xFF, min & 0xFF, (min >> 8) & 0xFF, max & 0xFF, (max >> 8) & 0xFF]);
			}

			case Cmd.DISCONNECT:
				this.invalidateSession();
				this.pwrClearEraseRange();
				this.chipName = '';
				return SimProgrammer.resp(StatusCode.OK);

			case Cmd.ABORT:
				return SimProgrammer.resp(StatusCode.OK);

			case Cmd.SET_POWER: {
				if (payload.length !== 1 || payload[0] > 1) {
					return SimProgrammer.resp(StatusCode.BAD_PARAM);
				}
				const on = payload[0] === 1;
				this.invalidateSession();
				const st = this.pwrSwitch(on);
				if (st === StatusCode.OK && on) {
					this.onTargetResetLoadNvr();
				}
				return SimProgrammer.resp(this.setErr(st));
			}

			case Cmd.RESET_RUN: {
				this.invalidateSession();
				const st = this.pwrSwitch(false) === StatusCode.OK ? this.pwrSwitch(true) : StatusCode.PWR_FAULT;
				if (st === StatusCode.OK) {
					this.onTargetResetLoadNvr();
					return SimProgrammer.resp(this.setErr(StatusCode.OK), [0x01]); // PGMSEQ_RST_CAP = 1 模拟复位
				}
				return SimProgrammer.resp(this.setErr(st));
			}

			case Cmd.SEND_BREAK:
				return SimProgrammer.resp(StatusCode.OK);

			case Cmd.SET_CHIP: {
				if (payload.length === 0 || payload.length > 24) {
					return SimProgrammer.resp(StatusCode.BAD_PARAM);
				}
				this.chipName = payload.toString('ascii');
				return SimProgrammer.resp(StatusCode.OK);
			}

			case Cmd.ENTER_PGM: {
				this.invalidateSession();
				let st: number;
				if (this.enterPgmScript.length > 0) {
					st = this.enterPgmScript.shift()!;
					if (st === StatusCode.PWR_FAULT) {
						// 外层 dapTransfer 会统一处理 PWR_FAULT 的 invalidateSession + pwrSwitch(false)
						return SimProgrammer.resp(this.setErr(st));
					}
				} else {
					const ps = this.pwrSwitch(false);
					if (ps !== StatusCode.OK) {
						st = ps;
					} else {
						// pgmseq 冷启动：断电确认 → 上电 → 电压稳定检查
						const sw = this.pwrSwitch(true);
						if (sw !== StatusCode.OK) {
							st = sw;
						} else {
							this.onTargetResetLoadNvr();
							st = this.pwrCheck() === StatusCode.OK ? (this.locked ? StatusCode.SECURITY_LOCKED : StatusCode.OK) : StatusCode.PWR_FAULT;
						}
					}
				}
				if (st === StatusCode.OK || st === StatusCode.SECURITY_LOCKED) {
					this.targetPowerOn = true;
					this.state = SimState.SYNCED;
				} else {
					// 失败回 IDLE 并关断目标电源、释放 DBG（cmd.c:271-275）
					this.pwrSwitch(false);
					this.state = SimState.IDLE;
				}
				return SimProgrammer.resp(this.setErr(st));
			}

			case Cmd.ERASE:
			case Cmd.WRITE_COMMIT:
			case Cmd.CR_TRIM_WRITE:
			case Cmd.WRITE_SECURE:
				return this.executeWrite(cmd, payload);

			case Cmd.FLASH_INIT: {
				if (this.state !== SimState.ERASED && this.state !== SimState.SYNCED) {
					return SimProgrammer.resp(this.setErr(StatusCode.STATE_ERROR));
				}
				this.invalidateSession(); // FLASH_INIT 执行前先失效会话，失败回 IDLE
				let st = this.pwrCheck();
				if (st === StatusCode.OK) {
					// 真机锁片在 L2 下载 DA 阶段会回 0xFD
					st = this.locked ? StatusCode.SECURITY_LOCKED : StatusCode.OK;
				}
				if (st === StatusCode.OK) {
					st = this.pwrCheck();
				}
				if (st === StatusCode.OK) {
					this.state = SimState.RW_MODE;
				}
				return SimProgrammer.resp(this.setErr(st));
			}

			case Cmd.WRITE_BEGIN: {
				if (this.state !== SimState.RW_MODE) {
					return SimProgrammer.resp(this.setErr(StatusCode.STATE_ERROR));
				}
				this.wlen = 0;
				this.woff = 0;
				this.wbuf = [];
				if (payload.length !== 4) {
					return SimProgrammer.resp(this.setErr(StatusCode.BAD_PARAM));
				}
				const addr = (payload[0] << 8) | payload[1];
				const size = (payload[2] << 8) | payload[3];
				if (size === 0 || size > WR_BUF_SIZE || addr + size > 0x10000) {
					return SimProgrammer.resp(this.setErr(StatusCode.BAD_PARAM));
				}
				this.waddr = addr;
				this.wlen = size;
				return SimProgrammer.resp(StatusCode.OK);
			}

			case Cmd.WRITE_DATA: {
				if (this.state !== SimState.RW_MODE) {
					return SimProgrammer.resp(this.setErr(StatusCode.STATE_ERROR));
				}
				if (this.wlen === 0 || this.woff >= this.wlen) {
					return SimProgrammer.resp(this.setErr(StatusCode.STATE_ERROR));
				}
				if (payload.length === 0 || this.woff + payload.length > this.wlen) {
					return SimProgrammer.resp(this.setErr(StatusCode.BAD_PARAM));
				}
				for (const b of payload) {
					this.wbuf.push(b);
				}
				this.woff += payload.length;
				return SimProgrammer.resp(StatusCode.OK);
			}

			case Cmd.READ_BEGIN: {
				if (this.state !== SimState.RW_MODE) {
					return SimProgrammer.resp(this.setErr(StatusCode.STATE_ERROR));
				}
				this.rlen = 0;
				this.roff = 0;
				if (payload.length !== 4) {
					return SimProgrammer.resp(this.setErr(StatusCode.BAD_PARAM));
				}
				const addr = (payload[0] << 8) | payload[1];
				const rlen = (payload[2] << 8) | payload[3];
				if (rlen === 0 || rlen > RD_BUF_SIZE || addr + rlen > 0x10000) {
					return SimProgrammer.resp(this.setErr(StatusCode.BAD_PARAM));
				}
				let st = this.pwrCheck();
				if (st === StatusCode.OK) {
					const bytes: number[] = [];
					for (let i = 0; i < rlen; i++) {
						bytes.push(this.readByte(addr + i));
					}
					this.rbuf = Buffer.from(bytes);
					this.roff = 0;
					st = this.pwrCheck();
				}
				if (st !== StatusCode.OK) {
					return SimProgrammer.resp(this.setErr(st));
				}
				this.rlen = rlen;
				return SimProgrammer.resp(StatusCode.OK);
			}

			case Cmd.READ_DATA: {
				if (this.state !== SimState.RW_MODE) {
					return SimProgrammer.resp(this.setErr(StatusCode.STATE_ERROR));
				}
				if (this.rlen === 0 || this.roff >= this.rlen) {
					return SimProgrammer.resp(this.setErr(StatusCode.STATE_ERROR));
				}
				const n = Math.min(this.rlen - this.roff, MAX_PAYLOAD);
				const data = this.rbuf.subarray(this.roff, this.roff + n);
				this.roff += n;
				if (this.roff >= this.rlen) {
					this.rlen = 0; // 取满清零，允许下一 READ_BEGIN（cmd.c:370-371）
				}
				return SimProgrammer.resp(StatusCode.OK, data);
			}

			case Cmd.QUIT: {
				if (this.state !== SimState.RW_MODE) {
					return SimProgrammer.resp(this.setErr(StatusCode.STATE_ERROR));
				}
				if (this.pendingLock) {
					this.locked = true;
					this.pendingLock = false;
				}
				this.invalidateSession();
				this.state = SimState.SYNCED;
				return SimProgrammer.resp(this.setErr(StatusCode.OK));
			}

			default:
				return SimProgrammer.resp(this.setErr(StatusCode.BAD_PARAM));
		}
	}

	/** cmd.c execute_write（含 L1 电压预检、单次 A5 授权、0x0D 保留会话与缓冲、非 0x0D 结果缓冲消费） */
	private executeWrite(cmd: number, payload: Buffer): Buffer {
		const rw = this.state === SimState.RW_MODE;
		const base = cmd === Cmd.ERASE ? 2 : cmd === Cmd.CR_TRIM_WRITE ? 3 : 0;
		let authorized = false;
		if (payload.length === base + 1 && payload[base] === 0xA5) {
			authorized = true;
		} else if (payload.length !== base) {
			return SimProgrammer.resp(this.setErr(StatusCode.BAD_PARAM));
		}
		if (!rw && !(cmd === Cmd.ERASE && this.state === SimState.SYNCED)) {
			return SimProgrammer.resp(this.setErr(StatusCode.STATE_ERROR));
		}
		if (cmd === Cmd.WRITE_COMMIT && (this.wlen === 0 || this.woff !== this.wlen)) {
			return SimProgrammer.resp(this.setErr(StatusCode.STATE_ERROR));
		}
		if (cmd === Cmd.ERASE) {
			this.pwrClearEraseRange();
		}

		const op: PwrWriteOp = { authorized, started: false, mv: 0 };
		let st = this.writeVoltage(op, this.voltageMvForWrite ?? this.vccMv());

		if (st === StatusCode.OK) {
			switch (cmd) {
				case Cmd.ERASE: {
					op.started = true;
					this.eraseCount++;
					const addr = (payload[0] << 8) | payload[1];
					if (addr === 0) {
						this.performChipErase();
					} else if (this.locked) {
						// 安全锁下扇区擦除不被接受
						st = StatusCode.SECURITY_LOCKED;
						break;
					}
					// 擦除末帧期间采样极值与结束判定（pwr_monitor_stop：max 超窗同样报 PWR_FAULT）
					const sampleMin = this.eraseSampleMinMv ?? this.vccMv();
					const sampleMax = this.vccMv() === PWR_ADC_ERROR_MV ? 5000 : this.vccMv();
					this.eraseMinMv = Math.min(sampleMin, sampleMax);
					this.eraseMaxMv = Math.max(sampleMin, sampleMax);
					st =
						this.eraseMaxMv < 3500 || this.eraseMaxMv > 5500
							? StatusCode.PWR_FAULT
							: this.writeVoltage(op, this.postWriteVoltageMv ?? sampleMin);
					break;
				}
				case Cmd.WRITE_COMMIT: {
					op.started = true;
					this.writeCommitCount++;
					for (let i = 0; i < this.wbuf.length; i++) {
						this.flash.set(this.waddr + i, this.wbuf[i]);
					}
					st = this.writeVoltage(op, this.postWriteVoltageMv ?? this.vccMv());
					break;
				}
				case Cmd.CR_TRIM_WRITE: {
					// 真机 DA 不实现 Spec 7.9 的 0x55 命令（回 ACK_ERROR）
					op.started = true;
					const ackSt = StatusCode.ACK_ERROR;
					const post = this.writeVoltage(op, this.postWriteVoltageMv ?? this.vccMv());
					st = post !== StatusCode.OK ? post : ackSt;
					break;
				}
				case Cmd.WRITE_SECURE: {
					op.started = true;
					this.flash.set(SECURE_ADDR, 0x01);
					this.pendingLock = true;
					st = this.writeVoltage(op, this.postWriteVoltageMv ?? this.vccMv());
					break;
				}
			}
		}

		if (st === StatusCode.PWR_CONFIRM) {
			// cmd.c:145-151：尚未发 L2，保留会话/锁状态/写缓冲/last_error，不调用 set_err
			return SimProgrammer.resp(StatusCode.PWR_CONFIRM, [op.mv & 0xFF, (op.mv >> 8) & 0xFF]);
		}

		if (cmd === Cmd.ERASE) {
			// 超时不代表未擦除：非 OK 会话回 IDLE；OK 才恢复 ERASED 或 RW_MODE
			this.invalidateSession();
			if (st === StatusCode.OK) {
				this.state = rw ? SimState.RW_MODE : SimState.ERASED;
			}
		}
		if (cmd === Cmd.WRITE_COMMIT) {
			this.wlen = 0;
			this.woff = 0;
			this.wbuf = [];
		}
		return SimProgrammer.resp(this.setErr(st));
	}
}
