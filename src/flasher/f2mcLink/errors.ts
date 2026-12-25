// 错误类型：L1 设备状态码与统一错误枚举。
// 对齐官方 v0.3.0 hmi/crates/f2mc-core/src/error.rs 与通信协议约定 §3.3。

export const StatusCode = {
	OK: 0x00,
	TIMEOUT: 0x01,
	SECURITY_LOCKED: 0x02,
	ACK_ERROR: 0x03,
	TARGET_CHK_ERROR: 0x04,
	BAD_PARAM: 0x05,
	UART_ERROR: 0x06,
	STATE_ERROR: 0x07,
	FRAME_CRC_ERROR: 0x08,
	BUSY: 0x09,
	UNSUPPORTED: 0x0A,
	ABORTED: 0x0B,
	PWR_FAULT: 0x0C,
	PWR_CONFIRM: 0x0D
} as const;

const STATUS_NAMES: Record<number, string> = {
	[StatusCode.TIMEOUT]: '目标应答超时',
	[StatusCode.SECURITY_LOCKED]: '目标已加安全锁',
	[StatusCode.ACK_ERROR]: '目标 ACK 错误',
	[StatusCode.TARGET_CHK_ERROR]: '目标侧校验和错误',
	[StatusCode.BAD_PARAM]: '请求参数非法',
	[StatusCode.UART_ERROR]: 'UART 底层错误',
	[StatusCode.STATE_ERROR]: '当前状态不允许该命令',
	[StatusCode.FRAME_CRC_ERROR]: '帧 CRC 错误',
	[StatusCode.BUSY]: '编程器忙',
	[StatusCode.UNSUPPORTED]: '硬件/固件不支持',
	[StatusCode.ABORTED]: '操作被中止',
	[StatusCode.PWR_FAULT]: '目标电源故障或电压异常（欠压/过压/过载短路/ADC 故障/USB 供电授权丢失，已自动关断输出）',
	[StatusCode.PWR_CONFIRM]: '严重欠压（3500–3799 mV，本条命令尚未下发目标，需确认授权）'
};

export function statusCodeText(code: number): string {
	return STATUS_NAMES[code] ?? `未知状态码 0x${code.toString(16).toUpperCase().padStart(2, '0')}`;
}

export type ProgErrorKind =
	| 'deviceStatus' // 设备返回非零状态码
	| 'securityLocked' // 目标已加安全锁（仅编程/擦除/恢复可整擦解锁；读取和校验遇锁停止）
	| 'lowVoltage' // 严重欠压 PWR_CONFIRM(0x0D)：本条未发 L2，携带有效 3500–3799 mV 读数
	| 'transport' // 传输层错误（USB/帧格式）
	| 'timeout' // USB 等待命令响应超时（固件可能仍在执行，禁止轮询/重发/乱发新命令）
	| 'hexFile' // 烧录文件解析/清洗错误
	| 'badParam' // 调用参数非法
	| 'verifyMismatch' // 读回校验不一致（区别于 USB 传输错误）
	| 'cancelled'; // 用户取消（含 ABORTED(0x0B) 映射）

export class ProgError extends Error {
	public readonly status: number | undefined;
	/** PWR_CONFIRM / lowVoltage 时携带的实测电压（mV） */
	public readonly mv: number | undefined;
	/** 结果未知或现场需保留时为 true：收尾不得向忙碌/失步会话强发 DISCONNECT 污染现场 */
	public readonly preserveScene: boolean;

	public constructor(
		public readonly kind: ProgErrorKind,
		message: string,
		status?: number,
		extra?: { mv?: number; preserveScene?: boolean }
	) {
		super(message);
		this.name = 'ProgError';
		this.status = status;
		this.mv = extra?.mv;
		this.preserveScene = extra?.preserveScene ?? false;
	}

	public static deviceStatus(code: number): ProgError {
		return new ProgError('deviceStatus', `设备状态：${statusCodeText(code)}`, code);
	}

	public static securityLocked(): ProgError {
		return new ProgError(
			'securityLocked',
			'目标已加安全锁（读取/校验已停止；仅烧录、擦除或恢复任务可整片擦除解锁，解锁将丢失原程序）',
			StatusCode.SECURITY_LOCKED
		);
	}

	public static lowVoltage(mv: number): ProgError {
		return new ProgError('lowVoltage', `目标严重欠压（5V_OUT ${mv} mV，低于 3.800 V、高于 3.500 V），未获确认授权，已停止擦写`, StatusCode.PWR_CONFIRM, {
			mv
		});
	}

	public static transport(message: string, preserveScene = false): ProgError {
		return new ProgError('transport', `传输错误：${message}`, undefined, { preserveScene });
	}

	public static timeout(): ProgError {
		return new ProgError('timeout', '命令响应超时', undefined, { preserveScene: true });
	}

	public static hexFile(message: string): ProgError {
		return new ProgError('hexFile', `烧录文件错误：${message}`);
	}

	public static badParam(message: string): ProgError {
		return new ProgError('badParam', `参数非法：${message}`);
	}

	public static verifyMismatch(address: number, expected: number, actual: number): ProgError {
		const hex2 = (value: number): string => `0x${value.toString(16).toUpperCase().padStart(2, '0')}`;
		const hex4 = (value: number): string => `0x${value.toString(16).toUpperCase().padStart(4, '0')}`;
		return new ProgError('verifyMismatch', `校验失败 @${hex4(address)}：写入 ${hex2(expected)}，读回 ${hex2(actual)}`);
	}

	public static cancelled(): ProgError {
		return new ProgError('cancelled', '已取消');
	}
}
