// New8FX 串行编程协议常量（目标侧 L2 层关键地址与参数）。
// 移植自 F2MC-8FX-Programmer hmi/crates/f2mc-core/src/new8fx.rs。

/** FLASH_INIT(0x05) 参数：MB95630H 时钟配置（固件据此完成 500 Kbps 切换） */
export const FLASH_INIT_XX = 0x02;
export const FLASH_INIT_YY = 0x7C;

/** NVR 校准区（CR Trimming 校准值存放地址，Blank Check / Verify 必须跳过） */
export const NVR_LOW = 0xFFBB;
export const NVR_HIGH = 0xFFBF;
/** Blank Check / Verify 必须跳过的三个地址（回写未生效前读回值可能与写入不一致） */
export const VERIFY_SKIP: readonly number[] = [0xFFBB, 0xFFBC, 0xFFBD];
/** 安全位地址（写 0x01 加锁，断电复位或 QUIT 后生效） */
export const SECURE_ADDR = 0xFFFC;

/** CR Trimming 比对地址表：NVR 与对应 RAM 镜像（Spec 7.11） */
export const CR_NVR_ADDRS: readonly number[] = [0xFFBB, 0xFFBC, 0xFFBD];
export const CR_RAM_ADDRS: readonly number[] = [0x0FE7, 0x0FE4, 0x0FE5];

// INIT DA.BIN：上位机不需要上传 DA（由编程器固件内嵌并在 FLASH_INIT 时下载到目标）。
// 事实核对：v0.2.0 与 v0.3.0 固件内嵌的均为 DA_SPEC_M1[198]（Spec V1.3.0 198 字节版本，
// 已在 MB95F698K 与 MB95F636K 实测可用；DA_TABLE 的 "69"/"63" 均指向它），不是早期传闻的 141B 版本。
