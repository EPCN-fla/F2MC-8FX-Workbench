// CMSIS-DAP v1（HID）传输层（扩展宿主侧）：枚举/打开编程器，DAP 包收发，可中断命令的取消令牌 → 带外 ABORT(0x12)。
// 对齐官方 v0.3.0 hmi/crates/f2mc-core/src/transport.rs 的 HidTransport 与取消/收口规则：
// - 仅 ENTER_PGM / RESET_RUN / SET_POWER 允许在传输期间注入 ABORT；物理擦除、FLASH_INIT、读写等绝不注入 ABORT；
// - 发过 ABORT 后收到任何首包都走 finishAbort（drain 300ms 吸收第二包后统一抛 cancelled），绝不把 ABORT 的 OK 当原命令成功；
// - 设备错误/线程意外退出后置 broken，requiresReconnect() 为 true，禁止在同一会话上继续收发。
// 全部 node-hid 同步原生调用在 hidWorker.ts 工作线程中执行，本模块只做消息收发与取消轮询，不阻塞扩展宿主事件循环。

import * as path from 'node:path';
import { Worker } from 'node:worker_threads';

import { ProgError } from './errors';
import type { CancelToken } from './flow';
import type { HidWorkerCall, HidWorkerRequest, HidWorkerResponse } from './hidWorker';
import type { DapTransport } from './vendor';

/** 读等待 tick：检查取消令牌的间隔 */
const CANCEL_TICK_MS = 100;
/** CMSIS-DAP v1 HID 报告：64B 包 */
const HID_PACKET_SIZE = 64;
/** 工作线程兜底超时（正常由工作线程侧 deadline 收尾，此为线程异常时的保险） */
const WORKER_GUARD_MS = 10_000;
/** close 请求等待工作线程关闭原生句柄的最长等待时间 */
const CLOSE_TIMEOUT_MS = 500;
/** ABORT 后吸收第二包响应的等待窗口（与官方 finish_abort 的 300ms 一致） */
const ABORT_DRAIN_MS = 300;

/** 允许注入带外 ABORT 的命令：ENTER_PGM(0x03)、SET_POWER(0x02)、RESET_RUN(0x0D)（对齐官方 interruptible） */
export function isInterruptibleDapRequest(request: Buffer): boolean {
	if (request.length < 2 || request[0] !== 0x80) {
		return false;
	}
	return request[1] === 0x03 || request[1] === 0x02 || request[1] === 0x0D;
}

export interface F2mcLinkChannelInfo {
	/** hidapi 设备路径（打开用） */
	path: string;
	/** USB 产品名 */
	product: string;
	/** USB 序列号（可能为空） */
	serial: string | undefined;
	/** USB VID / PID */
	vendorId: number;
	productId: number;
}

/** 用于测试注入的最小 Worker 句柄结构（与 node:worker_threads.Worker 对应方法兼容） */
export type HidWorkerHandle = Pick<Worker, 'postMessage' | 'on' | 'terminate'>;

export interface HidTransportOptions {
	cancelTickMs?: number;
	closeTimeoutMs?: number;
}

/** 枚举所有 CMSIS-DAP v1 HID 候选通道（由上层逐通道 PING 确认是否为 F2MC-LINK） */
export async function enumerateHidChannels(): Promise<F2mcLinkChannelInfo[]> {
	const worker = spawnWorker();
	try {
		const channels = await new Promise<F2mcLinkChannelInfo[]>((resolve, reject) => {
			const guard = setTimeout(() => reject(ProgError.transport('HID 枚举工作线程无响应')), WORKER_GUARD_MS);
			worker.once('error', error => {
				clearTimeout(guard);
				reject(ProgError.transport(error.message));
			});
			worker.once('exit', code => {
				clearTimeout(guard);
				reject(ProgError.transport(`HID 枚举工作线程异常退出（code ${code}）`));
			});
			worker.once('message', (message: HidWorkerResponse) => {
				clearTimeout(guard);
				if (message.type === 'enumerateResult') {
					resolve(message.channels);
				} else if (message.type === 'error') {
					reject(ProgError.transport(message.message));
				} else {
					reject(ProgError.transport(`HID 枚举返回意外消息 ${message.type}`));
				}
			});
			worker.postMessage({ id: 1, type: 'enumerate' } satisfies HidWorkerRequest);
		});
		return channels;
	} finally {
		await worker.terminate();
	}
}

export function describeChannel(channel: F2mcLinkChannelInfo): string {
	const vid = channel.vendorId.toString(16).toUpperCase().padStart(4, '0');
	const pid = channel.productId.toString(16).toUpperCase().padStart(4, '0');
	return `CMSIS-DAP v1 (HID) | ${channel.serial ?? '(no serial)'} | ${vid}:${pid}`;
}

function spawnWorker(): Worker {
	return new Worker(path.join(__dirname, 'hidWorker.js'));
}

interface PendingCall {
	resolve: (data: number[] | undefined) => void;
	reject: (error: Error) => void;
}

/** CMSIS-DAP v1 HID 传输：工作线程收发 + 宿主侧白名单取消轮询 + ABORT 双响应收口 */
export class HidTransport implements DapTransport {
	private readonly worker: HidWorkerHandle;
	private readonly calls = new Map<number, PendingCall>();
	private nextId = 1;
	/** 打开握手（首条命令前必须完成） */
	private readonly ready: Promise<void>;
	private readonly cancelTickMs: number;
	private readonly closeTimeoutMs: number;
	private cancel: CancelToken | undefined;
	/** 本次传输是否已发过 ABORT（幂等：一次传输内只发一次） */
	private aborted = false;
	private closed = false;
	private broken = false;
	private closePromise: Promise<void> | undefined;

	public constructor(
		private readonly channel: F2mcLinkChannelInfo,
		workerFactory?: () => HidWorkerHandle,
		options?: HidTransportOptions
	) {
		this.worker = workerFactory ? workerFactory() : spawnWorker();
		this.cancelTickMs = options?.cancelTickMs ?? CANCEL_TICK_MS;
		this.closeTimeoutMs = options?.closeTimeoutMs ?? CLOSE_TIMEOUT_MS;
		this.worker.on('message', (message: HidWorkerResponse) => this.onMessage(message));
		this.worker.on('error', (error: Error) => this.failAll(ProgError.transport(error.message)));
		this.worker.on('exit', (code: number) => {
			if (!this.closed) {
				this.failAll(ProgError.transport(`HID 工作线程意外退出（code ${code}）`));
			}
		});
		this.ready = this.call({ type: 'open', path: channel.path }).then(
			() => undefined,
			error => {
				if (!this.closed) {
					this.broken = true;
				}
				throw error;
			}
		);
		// open 失败由首条命令的 await this.ready 上报；此处吞掉避免未捕获拒绝
		this.ready.catch(() => undefined);
	}

	public setCancel(token: CancelToken): void {
		this.cancel = token;
	}

	public requiresReconnect(): boolean {
		return this.broken || this.closed;
	}

	public async dapTransfer(request: Buffer, timeoutMs: number): Promise<Buffer> {
		if (request.length > HID_PACKET_SIZE) {
			throw ProgError.badParam(`DAP v1 请求包 ${request.length} > ${HID_PACKET_SIZE} 字节`);
		}
		if (this.requiresReconnect()) {
			throw ProgError.transport('USB 传输已断开或失步，请重新连接。', true);
		}
		await this.ready;
		if (this.requiresReconnect()) {
			throw ProgError.transport('USB 传输已断开或失步，请重新连接。', true);
		}
		if (this.cancel?.cancelled && isInterruptibleDapRequest(request)) {
			throw ProgError.cancelled();
		}
		this.aborted = false;
		const checkAbort = (): void => {
			if (!this.aborted && this.cancel?.cancelled && isInterruptibleDapRequest(request)) {
				this.aborted = true;
				try {
					this.post({ id: 0, type: 'abort' });
				} catch {
					// 工作线程已退出时不再重复投递，交由 call/close 路径收尾
				}
			}
		};
		const cancelTimer = setInterval(checkAbort, this.cancelTickMs);
		try {
			const data = await this.call({ type: 'transfer', request: [...request], timeoutMs });
			if (!data) {
				if (this.aborted) {
					// 已发送 ABORT 但等待原响应仍超时：队列可能残留双包，锁死会话禁止继续发送
					this.broken = true;
				}
				throw ProgError.timeout();
			}
			if (this.aborted) {
				// 官方 finish_abort：发过 ABORT 后固件会分别回“原命令响应”和“ABORT 的 OK”，
				// 收到首包（无论 OK 还是 ABORTED）后必须再吸收一包，并统一返回 Cancelled。
				await this.finishAbort();
			}
			return Buffer.from(data);
		} finally {
			clearInterval(cancelTimer);
		}
	}

	private async finishAbort(): Promise<never> {
		try {
			await this.drain(ABORT_DRAIN_MS);
		} catch (error) {
			// 与官方 finish_abort 一致：排空第二包失败时不能假装队列已同步，锁定会话并上报传输错误
			if (!this.closed) {
				this.broken = true;
			}
			throw error instanceof ProgError ? error : ProgError.transport(String(error), true);
		}
		throw ProgError.cancelled();
	}

	public async drain(timeoutMs: number): Promise<Buffer | undefined> {
		if (this.requiresReconnect()) {
			throw ProgError.transport('USB 传输已断开或失步，请重新连接。', true);
		}
		await this.ready;
		if (this.requiresReconnect()) {
			throw ProgError.transport('USB 传输已断开或失步，请重新连接。', true);
		}
		const data = await this.call({ type: 'read', timeoutMs });
		return data ? Buffer.from(data) : undefined;
	}

	/** 幂等优雅关闭：先通知 worker 关闭原生 HID 句柄（带超时兜底），再终止 worker 线程 */
	public close(): Promise<void> {
		this.closePromise ??= this.closeInternal();
		return this.closePromise;
	}

	private async closeInternal(): Promise<void> {
		if (!this.closed) {
			this.closed = true;
			const closeCall = this.call({ type: 'close' }).catch(() => undefined);
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				await Promise.race([
					closeCall,
					new Promise<void>(resolve => {
						timer = setTimeout(resolve, this.closeTimeoutMs);
					})
				]);
			} finally {
				if (timer) {
					clearTimeout(timer);
				}
			}
		}
		try {
			await this.worker.terminate();
		} catch {
			// 线程已退出时 terminate 抛错忽略
		}
		this.failAll(ProgError.transport('传输已关闭'));
	}

	private call(message: HidWorkerCall): Promise<number[] | undefined> {
		return new Promise<number[] | undefined>((resolve, reject) => {
			const id = this.nextId++;
			this.calls.set(id, { resolve, reject });
			try {
				this.post({ ...message, id });
			} catch (error) {
				this.calls.delete(id);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	private post(message: HidWorkerRequest): void {
		this.worker.postMessage(message);
	}

	private onMessage(message: HidWorkerResponse): void {
		if (message.type === 'deviceError') {
			// 设备读线程错误（如拔出）：立即拒绝所有挂起操作，不等超时，并锁定会话需重连
			this.failAll(ProgError.transport(`HID 设备错误：${message.message}`));
			return;
		}
		const pending = this.calls.get(message.id);
		if (!pending) {
			return;
		}
		this.calls.delete(message.id);
		if (message.type === 'error') {
			if (!this.closed) {
				this.broken = true;
			}
			pending.reject(ProgError.transport(message.message, true));
		} else if (message.type === 'result') {
			pending.resolve(message.data);
		} else {
			pending.reject(ProgError.transport(`工作线程返回意外消息 ${message.type}`));
		}
	}

	private failAll(error: Error): void {
		if (!this.closed) {
			this.broken = true;
		}
		const pending = [...this.calls.values()];
		this.calls.clear();
		for (const call of pending) {
			call.reject(error);
		}
	}
}
