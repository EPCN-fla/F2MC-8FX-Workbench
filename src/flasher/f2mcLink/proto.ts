// L1 vendor 命令集的强类型客户端，含 BEGIN/DATA/COMMIT 分块流与分级电压查询/单次授权。
// 对齐官方 v0.3.0 hmi/crates/f2mc-core/src/proto.rs 与 docs/通信协议约定.md §3。
//
// 帧格式：请求 [0x80][CMD][LEN_L][LEN_H][PAYLOAD≤56B]，响应 [0x80][STATUS][DATA]。
// 状态机：IDLE →(ENTER_PGM)→ SYNCED →(ERASE)→ ERASED →(FLASH_INIT)→ RW_MODE（SYNCED 亦可直接 FLASH_INIT）。

import { interfaceErrorForName } from './chipdef';
import { ProgError } from './errors';
import { MAX_PAYLOAD, powerGradeFromMv, PowerGrade, transact, type DapTransport, type PowerStatus } from './vendor';

export { PowerGrade, powerGradeFromMv, powerGradeLabel, formatPowerStatus, type PowerStatus } from './vendor';

/** L1 命令 ID 表 */
export const Cmd = {
	PING: 0x01,
	SET_POWER: 0x02,
	ENTER_PGM: 0x03,
	ERASE: 0x04,
	FLASH_INIT: 0x05,
	WRITE_BEGIN: 0x06,
	WRITE_DATA: 0x07,
	WRITE_COMMIT: 0x08,
	READ_BEGIN: 0x09,
	READ_DATA: 0x0A,
	CR_TRIM_WRITE: 0x0B,
	QUIT: 0x0C,
	RESET_RUN: 0x0D,
	GET_STATE: 0x0E,
	WRITE_SECURE: 0x0F,
	SEND_BREAK: 0x10,
	DISCONNECT: 0x11,
	ABORT: 0x12,
	SET_CHIP: 0x13,
	GET_POWER: 0x14
} as const;

/** 各命令的单条响应等待超时（毫秒）；ERASE 上限 90 s（固件侧 60 s + 余量），ENTER_PGM 上限 70 s（固件 3 轮冷启动最坏约 58 s + 余量） */
export const Timeout = {
	PING: 1_000,
	SET_POWER: 5_000,
	ENTER_PGM: 70_000,
	ERASE: 90_000,
	FLASH_INIT: 5_000,
	WRITE_BEGIN: 1_000,
	WRITE_DATA: 1_000,
	WRITE_COMMIT: 5_000,
	READ_BEGIN: 2_000,
	READ_DATA: 1_000,
	CR_TRIM_WRITE: 2_000,
	QUIT: 2_000,
	RESET_RUN: 15_000,
	GET_POWER: 1_000,
	GET_STATE: 1_000,
	WRITE_SECURE: 2_000,
	SEND_BREAK: 1_000,
	DISCONNECT: 1_000,
	ABORT: 1_000,
	SET_CHIP: 1_000
} as const;

/** 单次严重欠压授权魔数：只附加在当条 ERASE / WRITE_COMMIT / CR_TRIM_WRITE / WRITE_SECURE 载荷末尾 */
export const ALLOW_SEVERE = 0xA5;

/** RESET_RUN 响应 DATA[0]：0=原生复位，其他值=断电/上电模拟复位 */
export type ResetMode = 'native' | 'simulated';

/** 单块写上限（WRITE_BEGIN/DATA/COMMIT 一个事务的总数据量） */
export const WRITE_BLOCK_MAX = 512;
/** 单块读上限（READ_BEGIN/DATA 一个事务的总数据量） */
export const READ_BLOCK_MAX = 1024;

function validateU8(name: string, value: number): void {
	if (!Number.isInteger(value) || value < 0 || value > 0xFF) {
		throw ProgError.badParam(`${name} ${value} 超出 8 位整数范围 0..=0xFF`);
	}
}

function validateU16(name: string, value: number): void {
	if (!Number.isInteger(value) || value < 0 || value > 0xFFFF) {
		throw ProgError.badParam(`${name} ${value} 超出 16 位整数范围 0..=0xFFFF`);
	}
}

/** F2MC-8FX 编程器 L1 客户端（泛型于传输层，真机/模拟器可互换） */
export class F2mcLinkClient {
	/** 固件版本（PING 后填充；重新 PING 前先清空） */
	public fwVersion: [number, number, number] | undefined;
	/** CR 校准寄存器有效位掩码（MB95F63* 高三位读出恒零 → 0x1F，其余 0xFF），由 setChip 设置 */
	public trimMask = 0xFF;

	public constructor(private readonly transport: DapTransport) {}

	/** PING(0x01)：连接握手。校验标识必须为 "F2MC-LINK" 并缓存版本 */
	public async ping(): Promise<string> {
		// 响应固定 12 B："F2MC-LINK"(9B) + FW版本(3B)；不能用尾零裁剪（如 [1,0,0] 尾零会被误裁）
		this.fwVersion = undefined;
		const data = await transact(this.transport, Cmd.PING, Buffer.alloc(0), 12, Timeout.PING);
		const id = data.subarray(0, 9).toString('latin1');
		if (id !== 'F2MC-LINK') {
			throw ProgError.transport('编程器标识不匹配（PING 返回非 F2MC-LINK），请选择 F2MC-LINK 通道。');
		}
		this.fwVersion = [data[9], data[10], data[11]];
		return id;
	}

	/** 固件版本是否 >= v0.3.0（支持 GET_POWER、分级电压查询与断电确认重试；旧固件对 0x14 回 BAD_PARAM 而非 UNSUPPORTED） */
	public supportsPowerStatus(): boolean {
		const v = this.fwVersion;
		if (!v) {
			return false;
		}
		return v[0] > 0 || (v[0] === 0 && (v[1] > 3 || (v[1] === 3 && v[2] >= 0)));
	}

	/** GET_POWER(0x14)：只读 PB0 电压与最近擦除极值；不切换电源、不修改编程状态，锁片也可查 */
	public async getPower(): Promise<PowerStatus> {
		const data = await transact(this.transport, Cmd.GET_POWER, Buffer.alloc(0), 7, Timeout.GET_POWER);
		const mv = data[1] | (data[2] << 8);
		const min = data[3] | (data[4] << 8);
		const max = data[5] | (data[6] << 8);
		const grade = powerGradeFromMv(mv);
		if (grade !== data[0] || min > max || max > 6600 || (mv > 6600 && mv !== 0xFFFF)) {
			throw ProgError.transport('GET_POWER 电压或分级无效');
		}
		const status: PowerStatus = { grade, mv };
		if (max !== 0) {
			status.eraseRange = [min, max];
		}
		return status;
	}

	/** SET_POWER(0x02)：目标供电开关（显式切换无论开关都使旧会话失效） */
	public async setPower(on: boolean): Promise<void> {
		await transact(this.transport, Cmd.SET_POWER, Buffer.from([on ? 1 : 0]), 0, Timeout.SET_POWER);
	}

	/**
	 * ENTER_PGM(0x03)：与目标握手进入编程模式；固件 v0.3.0 允许从任意状态完整断电重进。
	 * 内部最多执行三轮放电/上电/握手与时钟修改；失败回 IDLE（时钟第二帧报锁除外，报锁为 SYNCED）。
	 */
	public async enterPgm(): Promise<void> {
		await transact(this.transport, Cmd.ENTER_PGM, Buffer.alloc(0), 0, Timeout.ENTER_PGM);
	}

	/** ERASE(0x04)：擦除（SYNCED 态为 pre-init 形式，RW_MODE 态为读写模式内擦除）。addr=0x0000 整片擦除 */
	public async erase(addr: number): Promise<void> {
		await this.eraseWithPermission(addr, false);
	}

	/** 带单次严重欠压授权的 ERASE：allow=true 时载荷末尾附加唯一一个 0xA5 */
	public async eraseWithPermission(addr: number, allow: boolean): Promise<void> {
		validateU16('擦除地址', addr);
		const payload = allow ? Buffer.from([(addr >> 8) & 0xFF, addr & 0xFF, ALLOW_SEVERE]) : Buffer.from([(addr >> 8) & 0xFF, addr & 0xFF]);
		await transact(this.transport, Cmd.ERASE, payload, 0, Timeout.ERASE);
	}

	/** FLASH_INIT(0x05)：下载内嵌 DA 并切 500 Kbps（SYNCED/ERASED 可用），成功进入 RW_MODE；失败会话回 IDLE */
	public async flashInit(xx: number, yy: number): Promise<void> {
		validateU8('FLASH_INIT 参数 XX', xx);
		validateU8('FLASH_INIT 参数 YY', yy);
		await transact(this.transport, Cmd.FLASH_INIT, Buffer.from([xx, yy]), 0, Timeout.FLASH_INIT);
	}

	/**
	 * SET_CHIP(0x13)：下发大写型号名供固件匹配内嵌 DA，同时按系列设置本客户端 CR 比对掩码与接口禁区检查。
	 * DISCONNECT 后固件匹配结果复位默认（客户端若继续复用需重新下发）。
	 */
	public async setChip(chipName: string): Promise<void> {
		const name = chipName.trim().toUpperCase();
		const payload = Buffer.from(name, 'ascii');
		if (!/^[\x21-\x7E]+$/.test(name) || payload.length === 0 || payload.length > 24) {
			throw ProgError.badParam(`芯片型号格式或长度非法：${chipName}（须为 1..=24 字符可见 ASCII 型号名）`);
		}
		const reason = interfaceErrorForName(name);
		if (reason) {
			throw ProgError.badParam(`${name}: ${reason}`);
		}
		await transact(this.transport, Cmd.SET_CHIP, payload, 0, Timeout.SET_CHIP);
		// 630H 硬件手册 §27.3：高三位未定义，寄存器读出恒零
		this.trimMask = name.startsWith('MB95F63') ? 0x1F : 0xFF;
	}

	/**
	 * 阶段一：写缓冲装载（WRITE_BEGIN → WRITE_DATA×N），只写入编程器固件缓存，尚未向目标提交 L2 写。
	 * 在此之后检查用户取消最安全（取消后不再 commit 即不会触达目标）。
	 */
	public async stageWrite(addr: number, data: Buffer): Promise<void> {
		validateU16('写入起始地址', addr);
		if (data.length === 0 || data.length > WRITE_BLOCK_MAX) {
			throw ProgError.badParam(`stageWrite 长度 ${data.length} 超出 1..=${WRITE_BLOCK_MAX}`);
		}
		if (addr + data.length > 0x10000) {
			throw ProgError.badParam(`写入块末地址超出 0xFFFF（起始 0x${addr.toString(16)}，长度 ${data.length}）`);
		}
		const begin = Buffer.from([(addr >> 8) & 0xFF, addr & 0xFF, (data.length >> 8) & 0xFF, data.length & 0xFF]);
		await transact(this.transport, Cmd.WRITE_BEGIN, begin, 0, Timeout.WRITE_BEGIN);
		for (let offset = 0; offset < data.length; offset += MAX_PAYLOAD) {
			await transact(this.transport, Cmd.WRITE_DATA, Buffer.from(data.subarray(offset, offset + MAX_PAYLOAD)), 0, Timeout.WRITE_DATA);
		}
	}

	/** 阶段二：写提交（WRITE_COMMIT）。若收到 0x0D 被拒，固件保留完整写缓冲，确认后只需重发本方法（附 0xA5） */
	public async commitWrite(allow: boolean): Promise<void> {
		const payload = allow ? Buffer.from([ALLOW_SEVERE]) : Buffer.alloc(0);
		await transact(this.transport, Cmd.WRITE_COMMIT, payload, 0, Timeout.WRITE_COMMIT);
	}

	/** 一次性大块写（≤512B，仅 RW_MODE）：stageWrite + commitWrite(false) */
	public async writeBlock(addr: number, data: Buffer): Promise<void> {
		await this.stageWrite(addr, data);
		await this.commitWrite(false);
	}

	/** 大块读（≤1024B，仅 RW_MODE）：READ_BEGIN → READ_DATA×N（固件在 BEGIN 时已完成 L2 读） */
	public async readBlock(addr: number, len: number): Promise<Buffer> {
		validateU16('读取起始地址', addr);
		if (!Number.isInteger(len) || len <= 0 || len > READ_BLOCK_MAX) {
			throw ProgError.badParam(`readBlock 长度 ${len} 超出 1..=${READ_BLOCK_MAX}`);
		}
		if (addr + len > 0x10000) {
			throw ProgError.badParam(`读取块末地址超出 0xFFFF（起始 0x${addr.toString(16)}，长度 ${len}）`);
		}
		const begin = Buffer.from([(addr >> 8) & 0xFF, addr & 0xFF, (len >> 8) & 0xFF, len & 0xFF]);
		await transact(this.transport, Cmd.READ_BEGIN, begin, 0, Timeout.READ_BEGIN);
		const chunks: Buffer[] = [];
		let received = 0;
		while (received < len) {
			const want = Math.min(len - received, MAX_PAYLOAD);
			const chunk = await transact(this.transport, Cmd.READ_DATA, Buffer.alloc(0), want, Timeout.READ_DATA);
			chunks.push(chunk);
			received += chunk.length;
		}
		return Buffer.concat(chunks);
	}

	/** CR_TRIM_WRITE(0x0B)：保留的协议命令（真机 DA 不实现 0x55 写而恒回 ACK_ERROR，校准回写请走 stageWrite+commitWrite） */
	public async crTrimWrite(addr: number, data: number, allow = false): Promise<void> {
		validateU16('CR 校准写地址', addr);
		validateU8('CR 校准数据', data);
		const payload = allow ? Buffer.from([(addr >> 8) & 0xFF, addr & 0xFF, data, ALLOW_SEVERE]) : Buffer.from([(addr >> 8) & 0xFF, addr & 0xFF, data]);
		await transact(this.transport, Cmd.CR_TRIM_WRITE, payload, 0, Timeout.CR_TRIM_WRITE);
	}

	/** QUIT(0x0C)：退出读写模式回 SYNCED，波特率归位 62500；QUIT 后 L2 握手视为失效 */
	public async quit(): Promise<void> {
		await transact(this.transport, Cmd.QUIT, Buffer.alloc(0), 0, Timeout.QUIT);
	}

	/** RESET_RUN(0x0D)：复位目标运行用户程序；新固件返回 DATA[0] 上报复位方式（v0.3.0 本板恒为模拟） */
	public async resetRun(): Promise<ResetMode> {
		const data = await transact(this.transport, Cmd.RESET_RUN, Buffer.alloc(0), 1, Timeout.RESET_RUN);
		return data[0] === 0 ? 'native' : 'simulated';
	}

	/** GET_STATE(0x0E)：查询状态机 [state, lastErr]。不可用于长命令执行期间轮询；且 SYNCED 无法区分刚握手与 QUIT 后 */
	public async getState(): Promise<[number, number]> {
		const data = await transact(this.transport, Cmd.GET_STATE, Buffer.alloc(0), 2, Timeout.GET_STATE);
		return [data[0], data[1]];
	}

	/** WRITE_SECURE(0x0F)：写 0xFFFC=0x01 安全位（仅 RW_MODE），QUIT/断电复位后生效 */
	public async writeSecure(): Promise<void> {
		await this.secureWithPermission(false);
	}

	public async secureWithPermission(allow: boolean): Promise<void> {
		const payload = allow ? Buffer.from([ALLOW_SEVERE]) : Buffer.alloc(0);
		await transact(this.transport, Cmd.WRITE_SECURE, payload, 0, Timeout.WRITE_SECURE);
	}

	/** SEND_BREAK(0x10)：向目标发 UART Break（通信恢复用；擦除超时/结果未知后禁止乱发） */
	public async sendBreak(): Promise<void> {
		await transact(this.transport, Cmd.SEND_BREAK, Buffer.alloc(0), 0, Timeout.SEND_BREAK);
	}

	/** DISCONNECT(0x11)：断开通知（熄 LED、复位 IDLE、清 erase 极值、复位 DA 默认）。关闭设备前且固件空闲同步时发送 */
	public async disconnect(): Promise<void> {
		await transact(this.transport, Cmd.DISCONNECT, Buffer.alloc(0), 0, Timeout.DISCONNECT);
		// 固件 DISCONNECT 会复位 DA 匹配至默认，客户端同步复位 trimMask 防复用污染
		this.trimMask = 0xFF;
	}

	/** ABORT(0x12)：显式中止请求（空闲时幂等回 OK；带外取消由传输层在可中断白名单内自动发送） */
	public async abort(): Promise<void> {
		await transact(this.transport, Cmd.ABORT, Buffer.alloc(0), 0, Timeout.ABORT);
	}
}
