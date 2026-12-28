import { equal, ok, rejects } from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ProgError } from '../../../flasher/f2mcLink/errors';
import { Cmd, F2mcLinkClient } from '../../../flasher/f2mcLink/proto';
import { HidTransport, isInterruptibleDapRequest, type HidWorkerHandle } from '../../../flasher/f2mcLink/hidTransport';
import type { HidWorkerRequest, HidWorkerResponse } from '../../../flasher/f2mcLink/hidWorker';

const CHANNEL = {
	path: 'fake-hid-path',
	product: 'F2MC-LINK CMSIS-DAP',
	serial: 'FAKE001',
	vendorId: 0x1209,
	productId: 0xF2A1
};

/**
 * 内存模拟 HidWorker + 固件 HID IN 响应队列：
 * - 宿主 'transfer' 写帧后调用 onTransfer 脚本（脚本通过 emitFrame 注入固件 IN 报告）；
 * - 宿主 'read' 调用 nextResponse：有队首包立即返回，否则等到超时（测试内缩短为 ≤50ms）或新包到达；
 * - 宿主 'abort' 由 HidTransport 直接 postMessage，立即同步处理（不排队等 transfer）。
 */
class FakeWorker {
	public readonly posted: HidWorkerRequest[] = [];
	public readonly events: string[] = [];
	public terminateCalls = 0;
	public onTransfer: ((request: Buffer) => void) | undefined;

	/** 对应 hidWorker.ts 的 responses 队列与单一 nextResponse waiter */
	private readonly responses: Buffer[] = [];
	private waiter: { msgId: number; timer: ReturnType<typeof setTimeout> } | undefined;
	private readonly listeners = new Map<string, Array<(arg: unknown) => void>>();

	public postMessage(message: HidWorkerRequest): void {
		this.posted.push(message);
		this.events.push(`post:${message.type}`);
		if (message.type === 'open' || message.type === 'close') {
			setImmediate(() => {
				this.emit('message', { id: message.id, type: 'result', data: [] } satisfies HidWorkerResponse);
			});
			return;
		}
		if (message.type === 'abort') {
			// 与真实 worker 一致：ABORT 立即带外处理，不排进 transfer 等待队列
			this.handleAbortFrame();
			return;
		}
		if (message.type === 'transfer') {
			this.nextResponse(message.id, message.timeoutMs);
			setImmediate(() => this.onTransfer?.(Buffer.from(message.request)));
			return;
		}
		if (message.type === 'read') {
			// 测试内缩短空读等待到 ≤50ms，避免无第二包场景拖慢测试
			this.nextResponse(message.id, Math.min(message.timeoutMs, 50));
		}
	}

	private nextResponse(msgId: number, timeoutMs: number): void {
		const queued = this.responses.shift();
		if (queued) {
			setImmediate(() => this.emit('message', { id: msgId, type: 'result', data: [...queued] } satisfies HidWorkerResponse));
			return;
		}
		const timer = setTimeout(() => {
			this.waiter = undefined;
			this.emit('message', { id: msgId, type: 'result', data: undefined } satisfies HidWorkerResponse);
		}, timeoutMs);
		this.waiter = { msgId, timer };
	}

	/** 模拟固件 HID IN 报告到达（等价于 worker 内 opened.on('data')） */
	public emitFrame(bytes: number[] | Buffer): void {
		const buf = Buffer.isBuffer(bytes) ? Buffer.from(bytes) : Buffer.from(bytes);
		const pending = this.waiter;
		if (pending) {
			this.waiter = undefined;
			clearTimeout(pending.timer);
			this.emit('message', { id: pending.msgId, type: 'result', data: [...buf] } satisfies HidWorkerResponse);
		} else {
			this.responses.push(buf);
		}
	}

	/** 默认带外 ABORT 固件响应：先回 ABORT 自身的 OK，30ms 后回原命令的 ABORTED */
	public handleAbortFrame: () => void = () => {
		this.emitFrame([0x80, 0x00]);
		setTimeout(() => this.emitFrame([0x80, 0x0B]), 30);
	};

	public pendingIncoming(): number {
		return this.responses.length;
	}

	public on(event: string, listener: (...args: never[]) => void): HidWorkerHandle {
		const arr = this.listeners.get(event) ?? [];
		arr.push(listener as (arg: unknown) => void);
		this.listeners.set(event, arr);
		return this as unknown as HidWorkerHandle;
	}

	public async terminate(): Promise<number> {
		this.terminateCalls++;
		this.events.push('terminate');
		if (this.waiter) {
			clearTimeout(this.waiter.timer);
			this.waiter = undefined;
		}
		return 0;
	}

	private emit(event: string, payload: unknown): void {
		for (const fn of this.listeners.get(event) ?? []) {
			fn(payload);
		}
	}
}

function sleep(ms: number): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, ms));
}

describe('f2mcLink/hidTransport', () => {
	it('isInterruptibleDapRequest 仅放行 ENTER_PGM/RESET_RUN/SET_POWER（v1 vendor 0x80 通道）', () => {
		equal(isInterruptibleDapRequest(Buffer.from([0x80, Cmd.ENTER_PGM, 0, 0])), true);
		equal(isInterruptibleDapRequest(Buffer.from([0x80, Cmd.RESET_RUN, 0, 0])), true);
		equal(isInterruptibleDapRequest(Buffer.from([0x80, Cmd.SET_POWER, 1, 0, 1])), true);

		for (const cmd of [
			Cmd.ERASE,
			Cmd.FLASH_INIT,
			Cmd.WRITE_BEGIN,
			Cmd.WRITE_DATA,
			Cmd.WRITE_COMMIT,
			Cmd.READ_BEGIN,
			Cmd.READ_DATA,
			Cmd.WRITE_SECURE,
			Cmd.QUIT,
			Cmd.PING
		]) {
			equal(isInterruptibleDapRequest(Buffer.from([0x80, cmd, 0, 0])), false, `cmd=0x${cmd.toString(16)} 不可注入 ABORT`);
		}
		equal(isInterruptibleDapRequest(Buffer.from([0x81, Cmd.ENTER_PGM, 0, 0])), false);
		equal(isInterruptibleDapRequest(Buffer.from([0x80])), false);
	});

	it('ENTER_PGM 用户取消：即使先收到 ABORT 的 OK 包也按 cancelled 收口并排空第二包，后续 PING 不错位', async () => {
		const fake = new FakeWorker();
		fake.handleAbortFrame = () => {
			// 先回 ABORT 自身的 OK，再回一条原命令“看似成功”的迟到 OK——两包都绝不能当成 ENTER_PGM 成功或留给下一条！
			fake.emitFrame([0x80, 0x00]);
			setTimeout(() => fake.emitFrame([0x80, 0x00]), 40);
		};
		fake.onTransfer = request => {
			// 原命令本身模拟迟迟不主动回（由 ABORT 流程带外回包）
			if (request[1] === Cmd.PING) {
				setTimeout(() => fake.emitFrame(Buffer.concat([Buffer.from([0x80, 0x00]), Buffer.from('F2MC-LINK', 'latin1'), Buffer.from([0, 3, 0])])), 5);
			}
		};

		const transport = new HidTransport(CHANNEL, () => fake as unknown as HidWorkerHandle, { cancelTickMs: 10, closeTimeoutMs: 200 });
		transport.setCancel({ cancelled: false });
		const client = new F2mcLinkClient(transport);
		const token = { cancelled: false };
		transport.setCancel(token);

		setTimeout(() => {
			token.cancelled = true;
		}, 20);

		await rejects(client.enterPgm(), (error: ProgError) => error.kind === 'cancelled');
		await sleep(80); // 确保迟到的第二包有足够时间已被 drain 吸收

		const abortPosts = fake.posted.filter(m => m.type === 'abort');
		equal(abortPosts.length, 1, '一次传输只发一次 ABORT');
		equal(fake.pendingIncoming(), 0, 'ABORT 双响应必须全部从队列消费干净');

		// 紧接着重新握手：必须读到新的 PING 响应，而不是残留的 0x80 0x00 包
		const id = await client.ping();
		equal(id, 'F2MC-LINK');
		await transport.close();
	});

	it('ERASE 期间置取消令牌：传输层绝不注入 ABORT，原物理擦除响应仍正常返回', async () => {
		const fake = new FakeWorker();
		fake.onTransfer = request => {
			if (request[1] === Cmd.ERASE) {
				setTimeout(() => fake.emitFrame([0x80, 0x00]), 70); // 模拟 70ms 后擦除 ACK OK
			}
		};
		const token = { cancelled: false };
		const transport = new HidTransport(CHANNEL, () => fake as unknown as HidWorkerHandle, { cancelTickMs: 5, closeTimeoutMs: 200 });
		transport.setCancel(token);

		setTimeout(() => {
			token.cancelled = true;
		}, 15);

		const client = new F2mcLinkClient(transport);
		await client.erase(0); // 正常完成，不被取消打断
		await sleep(30); // 覆盖若干取消 tick 确认都没有 ABORT 发出
		equal(fake.posted.filter(m => m.type === 'abort').length, 0, '擦除期间不得向编程器发 ABORT(0x12)');
		await transport.close();
	});

	it('设备读错误（拔出）立即拒绝挂起请求并标记 requiresReconnect=true', async () => {
		const fake = new FakeWorker();
		fake.onTransfer = () => undefined; // 不主动回包
		const transport = new HidTransport(CHANNEL, () => fake as unknown as HidWorkerHandle, { cancelTickMs: 10, closeTimeoutMs: 100 });
		const client = new F2mcLinkClient(transport);
		equal(transport.requiresReconnect(), false);

		setTimeout(() => {
			(fake as unknown as { emit: (e: string, m: unknown) => void }).emit('message', { id: 0, type: 'deviceError', message: 'device unplugged' });
		}, 20);

		const start = Date.now();
		await rejects(client.ping(), (error: ProgError) => error.kind === 'transport' && error.message.includes('device unplugged'));
		equal(Date.now() - start < 500, true, '设备错误应立即失败而不是等满超时');
		equal(transport.requiresReconnect(), true);
		await transport.close();
	});

	it('close() 先请求 worker 关闭原生 HID 句柄再 terminate，且并发/重复调用幂等', async () => {
		const fake = new FakeWorker();
		fake.onTransfer = request => {
			if (request[1] === Cmd.GET_STATE) {
				fake.emitFrame([0x80, 0x00, 0, 0]);
			}
		};
		const transport = new HidTransport(CHANNEL, () => fake as unknown as HidWorkerHandle, { cancelTickMs: 10, closeTimeoutMs: 200 });
		const client = new F2mcLinkClient(transport);
		await client.getState(); // 确认 open 握手已完成

		await Promise.all([transport.close(), transport.close()]);
		const closeIdx = fake.events.indexOf('post:close');
		const termIdx = fake.events.indexOf('terminate');
		equal(closeIdx >= 0, true, '必须向 worker 发送 close 请求');
		equal(termIdx > closeIdx, true, 'terminate 必须发生在 close 消息投递之后');
		equal(fake.terminateCalls, 1, '重复 close 不得重复 terminate');
		equal(transport.requiresReconnect(), true);
	});

	it('通道已 broken 或 closed 时，后续 dapTransfer 与 drain 立即拒绝且不向 worker 投递新消息', async () => {
		const fake = new FakeWorker();
		fake.onTransfer = () => undefined;
		const transport = new HidTransport(CHANNEL, () => fake as unknown as HidWorkerHandle, { cancelTickMs: 10, closeTimeoutMs: 100 });
		const client = new F2mcLinkClient(transport);

		setTimeout(() => {
			(fake as unknown as { emit: (e: string, m: unknown) => void }).emit('message', { id: 0, type: 'deviceError', message: 'unplugged' });
		}, 10);
		await rejects(client.ping(), (error: ProgError) => error.kind === 'transport');
		equal(transport.requiresReconnect(), true);

		const postedBefore = fake.posted.length;
		await rejects(transport.dapTransfer(Buffer.from([0x80, Cmd.PING, 0, 0]), 100), (error: ProgError) => error.kind === 'transport' && error.preserveScene);
		await rejects(transport.drain(50), (error: ProgError) => error.kind === 'transport' && error.preserveScene);
		equal(fake.posted.length, postedBefore, '已失步通道绝不再向 worker 发送 transfer/read');
		await transport.close();
	});

	it('发过 ABORT 但原传输仍超时无应答：锁死 requiresReconnect 并抛 timeout（不假装取消同步）', async () => {
		const fake = new FakeWorker();
		fake.handleAbortFrame = () => undefined; // 模拟固件未返回任何包
		fake.onTransfer = () => undefined;
		const token = { cancelled: false };
		const transport = new HidTransport(CHANNEL, () => fake as unknown as HidWorkerHandle, { cancelTickMs: 5, closeTimeoutMs: 100 });
		transport.setCancel(token);

		setTimeout(() => {
			token.cancelled = true;
		}, 10);

		await rejects(
			transport.dapTransfer(Buffer.from([0x80, Cmd.ENTER_PGM, 0, 0]), 40),
			(error: ProgError) => error.kind === 'timeout' && error.preserveScene
		);
		equal(fake.posted.filter(m => m.type === 'abort').length, 1);
		equal(transport.requiresReconnect(), true, 'ABORT 后超时必须锁死通道禁止继续复用');
		await transport.close();
	});

	it('finishAbort 排空第二包时 worker 报传输错误：锁死通道并上报 transport 错误（不静默吞为 cancelled）', async () => {
		const fake = new FakeWorker();
		fake.handleAbortFrame = () => {
			fake.emitFrame([0x80, 0x0B]); // 首包返回
		};
		const origPost = fake.postMessage.bind(fake);
		fake.postMessage = message => {
			if (message.type === 'read') {
				fake.posted.push(message);
				setImmediate(() => {
					(fake as unknown as { emit: (e: string, m: unknown) => void }).emit('message', {
						id: message.id,
						type: 'error',
						message: 'hid read broken'
					});
				});
				return;
			}
			origPost(message);
		};
		const token = { cancelled: false };
		const transport = new HidTransport(CHANNEL, () => fake as unknown as HidWorkerHandle, { cancelTickMs: 5, closeTimeoutMs: 100 });
		transport.setCancel(token);
		setTimeout(() => {
			token.cancelled = true;
		}, 10);

		await rejects(
			transport.dapTransfer(Buffer.from([0x80, Cmd.ENTER_PGM, 0, 0]), 200),
			(error: ProgError) => error.kind === 'transport' && error.preserveScene
		);
		equal(transport.requiresReconnect(), true);
		await transport.close();
	});

	it('进入 dapTransfer 前取消令牌已置位且属于可中断命令：直接抛 cancelled 且不发送 transfer', async () => {
		const fake = new FakeWorker();
		const transport = new HidTransport(CHANNEL, () => fake as unknown as HidWorkerHandle, { cancelTickMs: 10, closeTimeoutMs: 100 });
		transport.setCancel({ cancelled: true });

		await rejects(
			transport.dapTransfer(Buffer.from([0x80, Cmd.ENTER_PGM, 0, 0]), 200),
			(error: ProgError) => error.kind === 'cancelled'
		);
		equal(fake.posted.filter(m => m.type === 'transfer').length, 0, '提前取消的可中断命令不得发往设备');
		await transport.close();
	});
});
