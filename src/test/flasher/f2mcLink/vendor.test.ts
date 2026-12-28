// vendor.transact 重试白名单、迟到响应排空门控与传输错误上下文单元测试。
import { equal, ok, rejects } from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ProgError, StatusCode } from '../../../flasher/f2mcLink/errors';
import { Cmd } from '../../../flasher/f2mcLink/proto';
import { ID_DAP_VENDOR0, powerGradeFromMv, PowerGrade, transact, type DapTransport } from '../../../flasher/f2mcLink/vendor';

class ScriptedTransport implements DapTransport {
	public readonly requests: Buffer[] = [];
	public drainCalls = 0;
	public constructor(
		private readonly handler: (request: Buffer, callIndex: number) => Promise<Buffer> | Buffer,
		public reconnectRequired = false,
		private readonly drainHandler?: () => Promise<Buffer | undefined>
	) {}
	public async dapTransfer(request: Buffer, _timeoutMs: number): Promise<Buffer> {
		this.requests.push(Buffer.from(request));
		return this.handler(request, this.requests.length);
	}
	public async drain(_timeoutMs: number): Promise<Buffer | undefined> {
		this.drainCalls++;
		return this.drainHandler ? this.drainHandler() : undefined;
	}
	public requiresReconnect(): boolean {
		return this.reconnectRequired;
	}
}

function pong(version: [number, number, number] = [0, 3, 0]): Buffer {
	return Buffer.concat([Buffer.from([0x80, 0x00]), Buffer.from('F2MC-LINK', 'latin1'), Buffer.from(version)]);
}

describe('f2mcLink/vendor transact v0.3.0 纪律', () => {
	it('非白名单命令在格式/传输错误上绝不自动重发；PING/GET_STATE 仅 Transport 错误可重试一次', async () => {
		const nonWhitelist = [
			Cmd.SET_POWER,
			Cmd.ENTER_PGM,
			Cmd.ERASE,
			Cmd.FLASH_INIT,
			Cmd.WRITE_BEGIN,
			Cmd.WRITE_DATA,
			Cmd.WRITE_COMMIT,
			Cmd.READ_BEGIN,
			Cmd.READ_DATA,
			Cmd.CR_TRIM_WRITE,
			Cmd.QUIT,
			Cmd.RESET_RUN,
			Cmd.WRITE_SECURE,
			Cmd.SEND_BREAK,
			Cmd.DISCONNECT,
			Cmd.ABORT,
			Cmd.SET_CHIP
		];
		for (const cmd of nonWhitelist) {
			const t = new ScriptedTransport((_request, callIndex) => (callIndex === 1 ? Buffer.from([0x81, 0x00]) : Buffer.from([0x80, 0x00])));
			await rejects(transact(t, cmd, Buffer.from([0]), 0, 500), (error: ProgError) => error.kind === 'transport');
			equal(t.requests.length, 1, `cmd=0x${cmd.toString(16)} 不应重发`);
			equal(t.drainCalls, 1, `cmd=0x${cmd.toString(16)} 传输错误后应尝试一次 drain`);
		}

		for (const cmd of [Cmd.PING, Cmd.GET_STATE]) {
			const t = new ScriptedTransport((_request, callIndex) =>
				callIndex === 1 ? Buffer.from([0x81]) : cmd === Cmd.PING ? pong() : Buffer.from([0x80, 0x00, 0, 0])
			);
			const result = await transact(t, cmd, Buffer.alloc(0), cmd === Cmd.PING ? 12 : 2, 500);
			ok(result.length > 0);
			equal(t.requests.length, 2, `cmd=0x${cmd.toString(16)} 白名单传输错误应重试一次`);
			equal(t.drainCalls, 1);
		}
	});

	it('drain 连收 3 包未排空、drain 抛错或 requiresReconnect 时禁止重发 PING', async () => {
		const drainQueue = [Buffer.from([0x80, 0]), Buffer.from([0x80, 0]), Buffer.from([0x80, 0]), undefined];
		let transferCalls = 0;
		const t1: DapTransport = {
			dapTransfer: async () => {
				transferCalls++;
				if (transferCalls === 1) {
					throw ProgError.transport('injected');
				}
				return pong();
			},
			drain: async () => drainQueue.shift()
		};
		await rejects(transact(t1, Cmd.PING, Buffer.alloc(0), 12, 500), (error: ProgError) => error.kind === 'transport');
		equal(transferCalls, 1);

		const t2 = new ScriptedTransport(
			() => {
				throw ProgError.transport('injected');
			},
			false,
			async () => {
				throw ProgError.transport('drain failed');
			}
		);
		await rejects(transact(t2, Cmd.PING, Buffer.alloc(0), 12, 500), (error: ProgError) => error.kind === 'transport');
		equal(t2.requests.length, 1);
		equal(t2.drainCalls, 1);

		const t3 = new ScriptedTransport(() => {
			throw ProgError.transport('usb broken');
		}, true);
		await rejects(transact(t3, Cmd.PING, Buffer.alloc(0), 12, 500), (error: ProgError) => error.kind === 'transport');
		equal(t3.requests.length, 1);
		equal(t3.drainCalls, 0);
	});

	it('超时先 drain 一次但绝不重发（即使 PING）；设备状态码错误既不 drain 也不重试', async () => {
		let timeoutDrain = 0;
		const tTimeout: DapTransport = {
			dapTransfer: async () => {
				throw ProgError.timeout();
			},
			drain: async () => {
				timeoutDrain++;
				return undefined;
			}
		};
		await rejects(transact(tTimeout, Cmd.PING, Buffer.alloc(0), 12, 100), (error: ProgError) => error.kind === 'timeout' && error.preserveScene);
		equal(timeoutDrain, 1);

		for (const st of [StatusCode.TIMEOUT, StatusCode.BAD_PARAM, StatusCode.PWR_FAULT]) {
			const t = new ScriptedTransport(() => Buffer.from([ID_DAP_VENDOR0, st]));
			await rejects(transact(t, Cmd.ERASE, Buffer.from([0, 0]), 0, 100), (error: ProgError) => error.kind === 'deviceStatus' && error.status === st);
			equal(t.requests.length, 1);
			equal(t.drainCalls, 0);
		}
	});

	it('擦写四命令的 transport 错误附命令名与“擦写结果未知，未重发”并标记 preserveScene', async () => {
		for (const cmd of [Cmd.ERASE, Cmd.WRITE_COMMIT, Cmd.WRITE_SECURE, Cmd.CR_TRIM_WRITE]) {
			const t = new ScriptedTransport(() => {
				throw new Error('hid write failed');
			});
			await rejects(
				transact(t, cmd, Buffer.alloc(0), 0, 500),
				(error: ProgError) => error.kind === 'transport' && error.preserveScene && error.message.includes('擦写结果未知，未重发')
			);
			equal(t.requests.length, 1);
		}
	});

	it('PowerGrade::from_mv 边界与固件 pwr_grade 完全一致', () => {
		const cases: Array<[number, number]> = [
			[0, PowerGrade.Off],
			[500, PowerGrade.Off],
			[501, PowerGrade.UnderVoltage],
			[3499, PowerGrade.UnderVoltage],
			[3500, PowerGrade.Severe],
			[3799, PowerGrade.Severe],
			[3800, PowerGrade.Warning],
			[4199, PowerGrade.Warning],
			[4200, PowerGrade.Drop],
			[4499, PowerGrade.Drop],
			[4500, PowerGrade.Normal],
			[5500, PowerGrade.Normal],
			[5501, PowerGrade.OverVoltage],
			[0xFFFF, PowerGrade.AdcError]
		];
		for (const [mv, expected] of cases) {
			equal(powerGradeFromMv(mv), expected, `mv=${mv}`);
		}
	});

	it('0x0D PWR_CONFIRM：合法 3500–3799 mV（含 64B HID 补零帧）映射为携带 mv 的 lowVoltage 且不重发/drain', async () => {
		const padded = Buffer.alloc(64, 0);
		padded.set([0x80, 0x0D, 0x10, 0x0E], 0); // 3600 mV
		const t = new ScriptedTransport(() => padded);
		await rejects(
			transact(t, Cmd.ERASE, Buffer.from([0, 0]), 0, 500),
			(error: ProgError) => error.kind === 'lowVoltage' && error.mv === 3600 && error.status === StatusCode.PWR_CONFIRM
		);
		equal(t.requests.length, 1);
		equal(t.drainCalls, 0);
	});

	it('0x0D 携带非严重欠压读数（3499、3800、0、0xFFFF 等）归为 Transport 错误（drain 一次但绝不重发）', async () => {
		for (const mv of [0, 500, 3499, 3800, 5000, 0xFFFF]) {
			const lo = mv & 0xFF;
			const hi = (mv >> 8) & 0xFF;
			const t = new ScriptedTransport(() => Buffer.from([0x80, 0x0D, lo, hi]));
			await rejects(
				transact(t, Cmd.ERASE, Buffer.from([0, 0]), 0, 500),
				(error: ProgError) => error.kind === 'transport' && error.preserveScene && error.message.includes('擦写结果未知，未重发')
			);
			equal(t.requests.length, 1);
			equal(t.drainCalls, 1);
		}
	});

	it('擦写四命令收到短包或错帧头响应时同样标记 preserveScene 且不重发', async () => {
		for (const cmd of [Cmd.ERASE, Cmd.WRITE_COMMIT, Cmd.WRITE_SECURE, Cmd.CR_TRIM_WRITE]) {
			for (const badResp of [Buffer.from([0x80]), Buffer.from([0x81, 0x00])]) {
				const t = new ScriptedTransport(() => badResp);
				await rejects(
					transact(t, cmd, Buffer.alloc(0), 0, 500),
					(error: ProgError) => error.kind === 'transport' && error.preserveScene && error.message.includes('擦写结果未知，未重发')
				);
				equal(t.requests.length, 1);
			}
		}
	});
});
