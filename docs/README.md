# Jin 文档

| 文档                                  | 中文                                   | 内容                                                                       |
| ------------------------------------- | -------------------------------------- | -------------------------------------------------------------------------- |
| [Overview](overview.md)               | [概览](overview.zh-CN.md)              | Jin 的优势与局限、与 Codex/OpenCode/Claude Code 的差异                     |
| [Getting started](getting-started.md) | [快速上手](getting-started.zh-CN.md)   | 首次运行、配置 Provider、完成第一个被批准的变更                            |
| [Providers & models](providers.md)    | [Provider 与模型](providers.zh-CN.md)  | 支持的协议、2026 模型预设、自定义请求头、搜索端点                          |
| [WAL format](wal.md)                  | [WAL 格式](wal.zh-CN.md)               | `.jin/wal.jsonl` 架构账本、记录、版本与 Git 合并驱动                       |
| [AGENTS.md rules](agents-md.md)       | [AGENTS.md 规则](agents-md.zh-CN.md)   | 两层规则文件、注入位置（扫描/规划/实现），以及语言规则如何落实到符号级意图 |
| [Execution sandbox](sandbox.md)       | [执行沙箱](sandbox.zh-CN.md)           | 默认开评估、读分级遮蔽、Windows helper 可行性与协议、diff 密钥扫描         |
| [Checkpoints](checkpoints.md)         | [实现检查点](checkpoints.zh-CN.md)     | refs/jin/checkpoints 钉住、含 untracked、restore 真可逆的范围与边界        |
| [WAL decisions](wal-decisions.md)     | [WAL 历史决策](wal-decisions.zh-CN.md) | 不能改写的历史决策、退役面板 stub 的本地删除说明                           |

核心设计一句话：**先审架构，再写代码**——你审的是意图和影响面，正确性交给自动检查 + 失败自修 + 架构一致性校验兜底。
