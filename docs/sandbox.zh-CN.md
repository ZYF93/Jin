# 执行沙箱

[English](sandbox.md)

沙箱限制 **agent** 的 shell 命令与项目检查（设置 → 执行隔离 → 沙箱）。它不是完整
OS 沙箱；每次运行都会在工具结果与 `.jin/cache/shell-audit.jsonl` 里报告实际达到的
隔离级别（`networkIsolation` / `filesystemIsolation` / `readIsolation`），
`"none"` 就如实报 `"none"`，不粉饰。

## 默认开（评估结论）

新装与从未设置过的存量设置默认**开**；存量里显式关掉的保持关，升级不会翻转
用户的选择。理由：沙箱关时模型写的命令继承完整环境（密钥、云凭证）、真实 HOME
与无限制网络/文件系统；开时最坏是检查因需要令牌/联网而失败——可见、可恢复，
关掉即可；关时最坏是凭证静默暴露。已知会坏的场景：私有源/需要令牌的 codegen、
联网装依赖、往 workspace 外写缓存。处理办法都是关掉沙箱或让检查不再依赖它们。

## 做什么

- **环境白名单**：只放行工具链变量，密钥类变量名一律剥离；HOME/TMPDIR 指进
  workspace 内的 `.jin/cache/sandbox-*`。
- **网络**：Linux `unshare` 网络命名空间、macOS `sandbox-exec` 禁网；
  Windows 只有检测到原生 helper 时才有（见下）。
- **写**：workspace 外写入在 Linux（mount namespace/bwrap 只读 bind）与
  macOS（profile 写白名单）上阻止；workspace 内越界写入跑完检测并报告，不回滚。
- **读分级**：已实现第一级——遮蔽真实 HOME 下的凭证目录（`~/.ssh`、`~/.aws`、
  `~/.gnupg`、`~/.kube`、`~/.npmrc` 等；Linux bind 空目录/`/dev/null`，
  macOS `(deny file-read*)`）。workspace 与工具链可读，其余文件系统仍可读：
  构建需要工具链，完整读白名单会以不可预测的方式弄坏编译器/SDK/包缓存。
  `readIsolation: "sensitive-masked"` 只表示第一级，不是读白名单。
- **diff 密钥扫描**：暂存编辑（`write_file`/`apply_patch`）只扫新增行，
  命中私钥/已知令牌格式则拒绝暂存并给出脱敏位置；改用环境变量，
  假 fixture 在行尾加 `jin-allow-secret` 注释。

## Windows helper（可行性与协议）

没有内置 Windows 机制，这是故意的：Job Object 只限资源、给不了文件/网络白名单；
受限令牌/AppContainer 必须在子进程启动前用原生 Win32 调用创建，Node 的
`spawn` 做不到，假装有只会报告不存在的隔离。可行路径是随应用签名分发的小型原生
helper（C++/Rust）：建受限令牌/AppContainer + Job Object 后 exec 命令。
Jin 已包含检测与包装侧，helper 存在且自检通过才用：

- 发现顺序：环境变量 `JIN_SANDBOX_HELPER`，其次应用可执行文件旁的
  `jin-sandbox-helper.exe`。
- 探针：`<helper> --self-test` 必须退出 0。
- 运行协议：
  `<helper> --root <workspace> --deny-network --mask-sensitive-reads -- <exe> <args…>`，
  须透传子进程退出码、stdio 与终止，不得放宽到 `--root`（读写）、工具链（读）
  与被遮蔽凭证目录（不可读）之外。
- 生效时三项隔离级别报 `windows-helper`；缺失或自检失败时 Windows 报 `"none"`，
  只靠环境白名单 + HOME 重定向 + 写入检测。helper 出货前，需要真隔离的
  Windows 用户请在 WSL2 或虚拟机里跑 Jin。
