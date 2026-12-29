# WAL 历史：不能改写的决策

[English](wal-decisions.md)

格式规范见 [wal.zh-CN.md](wal.zh-CN.md)。本文记录其背后的**历史决策**——已经写进
现存 `.jin/wal.jsonl` 的选择，改代码改不掉。动其中任何一条都必须是能永远读旧
历史的迁移，而不是改写历史。

## WAL 只追加，历史永不改写

- 记录内容寻址（`hash` 覆盖规范化记录）且以 `parents` 因果链接。改或删一条旧
  记录会破它的 hash、孤立它的子记录，并与已合并它的每个克隆分叉。应用内和手工
  都没有“修旧记录”这个操作。
- 纠正一律是**新记录**：批错了用 `cancelled` / `rolled_back` 决策取代，结构错了
  在新版本里发新 op。被拒版本永远留在历史里，fold 时不应用即可。
- 唯一允许整文件重写的是 Git merge driver，而它写的是两侧的确定性**并集**——
  不丢、不改，语义顺序来自 `parents` + HLC。
- Schema 演进只能增量，或提供从旧 WAL 重建快照的迁移；WAL 本身不迁移。
  文档项目的 `document` 节点 kind 就是这样加的：没有它的旧 WAL 照常 fold，
  新 WAL 可以含它，且每个校验节点 kind 的枚举都必须接受它——校验器落后于
  写入器，就会拒绝写入器已经产出的历史。

## 已经写进数据的决策

- **一版本一 intent；批准绑定变更集。** `decision.diffHash` 覆盖 intent +
  有序 ops + touches；`baseHash`/`targetHash` 是审计元数据（审阅者当时看到的），
  合并移动全局快照但变更集仍不相交时只警告不失败。
- **Agent 永不追加决策。** 决策由主进程在用户批准后写。`signature` 是真签名
  方案的占位；旧记录带占位值，未来的方案必须把旧记录验为“未签名”而非无效。
- **约束变更也是 WAL 记录**（`t: "constraint"`），哪怕规则本体在
  `.jin/constraints.json`，这样规则历史能随其余历史一起合并，而不是无记录的
  旁路编辑。
- **SQLite 可丢弃。** 它是 WAL 的物化，可删可重建；反过来永不成立。
- **密钥永不进 `.jin/`。** 万一进了（比如用户把 key 粘进 goal），补救是轮换
  密钥——WAL 无法擦除而不破所有 hash 与克隆。彻底清除是仓库级历史改写
  （filter-repo + 强推 + 所有克隆重克隆），是应用外的人工决策，永不是应用功能。

## 退役面板 stub：本地删除说明

`src/components/SettingsDialog.tsx`、`src/components/GitPanel.tsx`、
`src/components/ConstraintPanel.tsx` 是空 stub（`export {}`）。面板已退役
（设置迁到 `SettingsPage`/`SettingsSections`，git 迁到 `GitPage`），无人 import
它们。它们还在，是因为发布本仓库的快照推送通道删不了远端文件，覆盖成 stub 是它
能表达的最强删除。

在普通本地克隆里真正删掉：

```sh
git rm src/components/SettingsDialog.tsx \
       src/components/GitPanel.tsx \
       src/components/ConstraintPanel.tsx
# 确认无人引用（只应剩一处历史注释）
grep -rn "SettingsDialog\|GitPanel\|ConstraintPanel" src electron shared
git commit -m "chore: remove retired panel stubs"
git push
```

不要在将经快照通道发布的树里删：删除到不了远端，下一次快照还会把 stub 静默
复活。本地 `git rm` 落到远端后 stub 对所有人消失，本节可随之删除。
