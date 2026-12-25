// ProgError 与 StatusCode v0.3.0 扩展单元测试。
import { equal, ok } from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ProgError, StatusCode, statusCodeText } from '../../../flasher/f2mcLink/errors';

describe('f2mcLink/errors v0.3.0', () => {
	it('PWR_CONFIRM(0x0D) 状态码与 PWR_FAULT 综合文案', () => {
		equal(StatusCode.PWR_CONFIRM, 0x0D);
		ok(statusCodeText(StatusCode.PWR_CONFIRM).includes('严重欠压'));
		const faultText = statusCodeText(StatusCode.PWR_FAULT);
		for (const kw of ['欠压', '过压', 'ADC', 'USB']) {
			ok(faultText.includes(kw), `PWR_FAULT 文案应包含 ${kw}：${faultText}`);
		}
	});

	it('lowVoltage 携带 mv 与 0x0D 状态码；verifyMismatch 归类为校验错误而非传输错误', () => {
		const low = ProgError.lowVoltage(3620);
		equal(low.kind, 'lowVoltage');
		equal(low.mv, 3620);
		equal(low.status, 0x0D);

		const v = ProgError.verifyMismatch(0x8123, 0x12, 0x34);
		equal(v.kind, 'verifyMismatch');
		ok(v.message.includes('0x8123') && v.message.includes('0x12') && v.message.includes('0x34'));
		ok(!v.message.includes('传输错误'));
	});

	it('timeout 默认标记 preserveScene（超时后禁止向会话乱发 DISCONNECT）', () => {
		equal(ProgError.timeout().preserveScene, true);
		equal(ProgError.transport('ordinary').preserveScene, false);
	});
});
