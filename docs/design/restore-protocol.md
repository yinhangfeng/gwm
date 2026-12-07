# sweep 回收站恢复协议（安全修复契约）

本文是 `gwm sweep trash restore` 的安全契约：旧实现曾在全量审查中被证实在特定交错下仍会丢数据，
因此这里记录实际采用的非原子恢复、保留备份与 fail-closed 边界。设计文本不构成验收证据，
行为以 `packages/gwm/src/__tests__/sweep-restore-*.test.ts` 为准。

## 1. 用户合同

- 先整体检查，展示恢复计划，由用户确认后再执行。
- 每项执行前重新核验；遇到每个问题暂停，给出可选处理方式。
- `--yes` 仅跳过询问，采用安全默认行为；不跳过检查、不覆盖、不强占分支、不自动改用 detached。
- 预检已经发现的问题也要在总览里列出，不能开始写回后才披露。
- 恢复允许逐项成功，不承诺整批事务回滚，更不承诺恢复整个仓库到过去的时间点。

## 2. 必须撤销的旧假设

现有 `restoreWorktreeAdmin` 直接以 `force:true` 复制旧 admin 到 common Git 目录，未验证分支占用、分支 tip、admin 复用和存档路径。不能继续作为注册方式。

旧 worktree 的 HEAD/index 不能在分支已前进时挂回同名分支；“branch ref 保留”也不代表旧提交永远存在（分支可能删除/rebase、Git GC 可能清掉对象）。

`rename` 目标检查不是 no-clobber 原子保证，递归删除中途失败后改回目录名不是内容回滚。文档必须去掉“不会留下半删批次”等绝对承诺。

## 3. 命令与交互

```bash
gwm sweep trash restore <batch|latest> --dry-run [--json]
gwm sweep trash restore <batch|latest>
gwm sweep trash restore <batch|latest> --yes [--json]
```

现有 `--item` 保留；`--on-conflict suffix` 可作为显式选择策略，但不能取消其它安全门禁。新路径和 detached 都是显式决策，不是默认回退。

### 总体预检

逐项展示：对象类型、原路径、目标路径、备份完整性、预计写入大小、worktree 仓库身份/原提交/分支现 tip/分支持有路径、问题列表及安全默认动作。

- `READY`：可以按原意恢复。
- `NEEDS_DECISION`：路径冲突、分支占用或分支发生变化等，需要用户选择。
- `BLOCKED`：备份损坏、身份无法证明、路径越界/符号链接、Git 对象缺失等，不允许以“继续”绕过。

用户先确认：“执行本批次的恢复计划？默认恢复 READY，冲突项逐一询问，拒绝项保持备份。”总体确认默认取消，空输入/否/EOF无修改。TTY 必须同时确认 stdin 与 stderr 是终端，提示走 stderr；不读取管道作为确认。

### 执行中的问题

确认总览只授权当前计划，不授权未来意外。每项重新核验，有变化就重新分类并询问。

每个问题提供：

1. 跳过此项（默认；保留备份）；
2. 在另一个空路径恢复（仅在身份、完整性等检查通过时）；
3. 在原提交恢复为 detached worktree（仅 worktree 分支问题且对象可用时）；
4. 停止整次操作（已完成项保留，未完成项不动）。

不提供“强制覆盖”“强制占用分支”“覆盖旧 admin”“忽略路径/身份检查”。用户为某项选择替代动作后要展示新目标/HEAD/注册方式，重新检查后才能执行。多个问题同时存在时必须全部解决，不能用 suffix 解决路径问题后忽略分支占用。

### 模式约定

| 模式               | 行为                                                                         |
| ------------------ | ---------------------------------------------------------------------------- |
| TTY，无 `--yes`    | 总览确认后逐项询问；问题默认 skip                                            |
| `--yes`            | READY 执行；NEEDS_DECISION/BLOCKED 跳过；不读 stdin                          |
| 非 TTY，无 `--yes` | 只返回预检及 CONFIRMATION_REQUIRED；零写入                                   |
| `--dry-run`        | 整体只读，不导入对象、不创建 staging、不写 journal、不获取会产生文件的锁     |
| `--json`           | 不隐式询问；写操作需要 `--yes`；stdout 单份 envelope，报告给出决定与跳过理由 |
| EOF/取消           | 停止，未开始项不动；不把 EOF 当作 yes                                        |

建议退出码：全部完成/无选中对象 0；因问题跳过或执行失败的部分结果 1；用户取消/确认缺失使用稳定错误码。结果明确区分 planned、restored、skipped、failed、interrupted。

## 4. 冲突状态矩阵

| 情况                                               | 安全默认                           | 可显式选择                                                 |
| -------------------------------------------------- | ---------------------------------- | ---------------------------------------------------------- |
| 原路径空缺，文件存档完整                           | 恢复                               | 选择其它空路径                                             |
| 同路径重新生成了文件/目录，含 dangling symlink     | 跳过，不覆盖也不合并               | 新空路径/suffix（重新检验）                                |
| suffix 路径也存在                                  | 跳过                               | 再选新空路径；不继续覆盖 suffix                            |
| 同批多个条目目标相同或父子包含                     | 阻止相关项执行                     | 整体重新选目标并生成计划                                   |
| worktree 分支未占用且 tip=清理时 HEAD              | 恢复为原分支 worktree              | detached 原 HEAD                                           |
| 分支由另一个 worktree 持有（包括 locked/prunable） | 跳过，不 steal/prune/unlock        | detached 原 HEAD + 空目标路径                              |
| 分支前进/rebase/reset，tip!=原 HEAD                | 跳过，不 reset 分支                | detached 原 HEAD                                           |
| 分支删除                                           | 跳过，不自动建分支                 | detached 原 HEAD；新分支应作为后续显式需求                 |
| 原 admin 名已经复用                                | 不复写，使用 Git 分配的新 admin    | 若其它条件全部合格，支持 Git 命令注册                      |
| 原 common 被移动                                   | 身份未确认时跳过                   | 用户指定新仓库后重新核验，不能只凭 URL 相同                |
| 原 common 被删除或换成另一个仓库                   | 阻止 Git 恢复                      | 仅恢复文件到新空路径（标明不是有效 worktree）              |
| 原 HEAD 不再存在                                   | 阻止 Git 恢复                      | 使用清理时独立保存且验证通过的对象存档；没有则只能文件恢复 |
| 批次缺清单/校验失败/源 symlink/路径越界/权限不安全 | 阻止，不允许 --yes 绕过            | 修复备份/人工处理                                          |
| 清理时选永久 remove 而非 trash                     | 没有文件回退可用                   | 仅按当前可用 branch/对象重建，不能承诺 ignored 内容恢复    |
| 执行中目标、分支持有者、HEAD、仓库身份改变         | 中止当前项，保留备份               | 重新预检和确认                                             |
| 磁盘满/复制失败/注册失败                           | 停止当前项，记录恢复进度，保留备份 | 重试/跳过/停止                                             |

## 5. worktree 的保存与恢复契约

### 清理前保存（必须配套修改，不是只修 restore）

每项独立命名空间，不能按 admin basename 共享目录：不同仓库可能都有 `worktrees/wt`。

至少保存：唯一 itemId、原路径、原 HEAD OID、清理时分支名和 tip、仓库身份关联、tracked tree/index 可核验信息、所有工作区文件（含 ignored）、存档完整性摘要。admin 可存用于诊断，但不作为可写入的注册数据。

若承诺“分支删除并 GC 后仍能恢复”：清理前还需保存原 HEAD 可达对象的自包含 bundle，并验证它不依赖之后可能消失的对象（已实现：`sweep-object-archive.ts`，创建后在全空 bare 仓 unbundle + `fsck --full --strict` 并确认原提交可读；超过体积上限或校验失败即放弃清理）。不能用 branch 名或旧 admin 代替对象备份。验证必须在空的隔离对象库中进行 unbundle + fsck，检查原 HEAD 可达对象完整性；只看 `git bundle verify`/unbundle退出0不够（Git 2.39.5浅克隆反例已出现：两者成功而 fsck缺父提交失败）。对象存档/内容清单验证失败必须放弃该项清理，不能降级后仍声称完整可恢复。

这会增加备份空间和 I/O，应在清理预览显示；bundle、LFS、submodule、alternate、shallow、sparse 等必须有明确支持范围。第一版对无法独立验证完整性的类型 fail-closed。LFS 外部内容不能仅靠 Git bundle 恢复。

### 实际恢复流程（非原子；失败保留现场）

1. 只读预检：严格读取清单与 journal，验证原 payload 快照、bundle 摘要、当前授权根、仓库身份、目标关联冲突和真实注册状态。文件、目录、链接根类型分别处理；旧缺快照或身份的数据拒绝自动恢复。
2. 总体确认后在锁内重检整个计划；变化则重新确认。开始逐项决策前持久建立 guard，等待用户时只释放执行锁，保留持久保护。EOF/停止让未开始项保持 pending。
3. 每项在执行前重检。新路径和 branch/detached 是独立授权；仅选择新路径不隐式 detached。选择替代动作后展示新路径/模式/提交，并再次确认。
4. worktree 用受支持的 `git worktree add --no-checkout` 在最终路径新建注册；立即持久记录目标/admin 身份，检查 HEAD 与 symbolic-ref。续跑须验证原路径、来源摘要、目标/admin/common 身份和模式。发现未知 staged 内容，先保留并拒绝 `read-tree`。
5. 使用原快照逐节点独占复制，根 `.git` 由新注册生成，嵌套 `.git` 属于用户数据。文件流式写入并 fsync；已有节点只在与快照一致时复用，缺失节点补上。中断留下部分文件或不同内容时拒绝自动认领，不以 inode 单独判断。
6. 校验源和目标均符合原快照，并再次核 Git 注册、HEAD/index/分支；持久提交 journal 后报告 `restored`，但 `backupReleased:false`。原 payload/admin/bundle **继续保留到批次 retention purge**，恢复期间不立即删除。
7. 任一步失败均记录真实阶段并保留目标、注册、备份与 guard。恢复引擎没有自动强制删除、reset、旧 admin 回写或目录清理路径。已有目标绑定的失败尝试不能被新路径覆盖审计，需先人工核验。
8. 完整且 committed 的同一目标可幂等重跑：只验证，不重建注册、不改 index/ref。CLI 预检实际读取 journal，使可信续跑可在 `--yes` 下执行，而非测试硬传动作绕过计划。

如果原 HEAD 缺失：只在明确选择 detached 后导入已校验对象存档，导入只写对象、不改 ref。第一次打包使用独占空 bare 仓 unbundle + fsck；预检只读核对已保存 sha256/bytes，不写 scratch。对象验证现场位于批次外审计目录，未知新增内容不自动清理。

**未采用的设计**：双 staging + 原子 no-clobber 发布需要平台级原语和分发策略，当前没有实现。最终路径注册与内容完成之间不是事务；普通 Git/Node 操作不提供抵御任意同 UID 进程或跨 Git/文件系统回滚的保证。

## 6. 持久状态、锁与保留期

每项状态建议：planned → copying → registered → verified → committed；错误记录 failed/interrupted，不把异常状态自动当作成功清除。

- 批次及 journal 必须原子写、可验证；pending 清单在移动/删除源之前落盘，解决先搬后记账的孤儿问题。
- tool 锁涵盖 clean/restore/purge 同一批次及目标/common操作。长时间询问前尽量释放执行锁，确认后重取并完整核验；不要假定一次预检永远有效。
- gwm 锁不能隔离原生 Git、编辑器、文件管理器。Git 自身的分支占用与 ref 校验作为额外门禁；外部竞态失败时保留备份。
- 恢复进行中、失败待重试、半批恢复状态必须在自动 purge 中保护，不因到期清理掉唯一备份。不能永久依赖内存状态，重启后也能识别。
- 过期按批次判定，但“整批删”不是原子文件系统事务。先隔离批次再逐文件删除，失败保留清单/tombstone和进度；不能声称改回名字恢复了已经删除的数据。
- 已 restored 但尚未记录 committed 的条目，重试必须验证目标属于本次操作，不能按 target_exists 误报失败或覆盖新文件。journal 必须绑定事务 ID、itemId、来源摘要、目标设备/inode、新 admin 身份及模式；只凭路径或工具命名不能认领/清理目录，外来文件出现时暂停。
- 多批次并非彼此独立：恢复计划要统一识别跨批次的同路径、父子包含、同分支占用，不按“先恢复旧批，再恢复新批”默认覆盖，也不能把多个不同时间快照自动合并。

## 7. 第一版验收测试矩阵

正常文件恢复；再生成目标的 skip/suffix；dangling symlink及祖先替换；重复/父子目标；部分成功；TTY否/EOF/停止；非TTY/JSON缺--yes零写入；--yes冲突默认skip；dry-run零写入；恢复与purge互斥。

真实 Git fixtures：分支占用（干净/脏/locked/prunable）；分支tip变化（前进/rebase/reset/删除）；原OID缺失与bundle恢复；common移动/换仓库；admin名字复用；原路径重用；两个仓库相同admin basename；suffix/detached恢复；完整恢复后git status、symbolic-ref、注册列表和ignored内容校验。

故障注入：保存清单前后中断、移动前后中断、复制ENOSPC、对象验证失败、注册失败、发布冲突、验证失败、journal提交失败、恢复后进程崩溃、到期purge与未完成journal。每个失败断言：没有覆盖/强占分支/改变其它worktree，唯一备份还在，重试可解释。

## 8. 独立审查结论与补充合同

两位独立 Reviewer：`restore-design`（Git 恢复可执行性）、`restore-failure`（交互与故障）。均有条件认可方向，不认为当前实现或本方案已证明全链路安全。以下补充属于实现前必须满足的合同。

### 8.1 询问、锁与 purge 的精确时序

- 总确认前可以释放执行锁，不写恢复保护；此时 purge 可以改变批次。用户确认后重取锁并重新核验**整个计划**，批次、目标或Git事实变了则重新展示并确认，不能只检查下一项。
- 开始第一项之前，必须先持久写入 `recovery-pending` 保护；发生问题需释放执行锁询问时，该保护已存在且仍有效。
- 保护不依赖 PID 活着、锁存在或超时 lease；进程崩溃、重启或人工解除 stale 锁后仍阻止自动 purge。
- `purge --batch` 只表示忽略年龄，不授权毁掉正在恢复的备份，也必须遵守恢复保护。
- journal 损坏、写失败、未知 staging、`.purging-*` 中断状态均 fail-closed：不得自动清理。
- 普通冲突跳过的残余批次，在持久 journal 中重新给予 `trash.retention` 时长的恢复宽限期（保留原 createdAt用于审计）；失败/未知恢复状态持续保护直到明确处理。不得刚提示跳过就按原创建时间把它清掉。

### 8.2 日志持久化与停止规则

- 副作用前准备记录必须绑定 operationId、itemId、batch 身份、source/payloadStage/registeredStage/final/common身份与预期 HEAD。
- 原子写不等于落盘：实现必须定义临时文件写入、文件 fsync、rename、父目录 fsync 的顺序和平台支持范围；无此能力不承诺掉电后完整恢复。
- 不能仅凭重启后“读到 committed”就解除保护：隔离故障注入表明 rename 后父目录 fsync失败时新日志已经可见。独立 `recovery-pending` 哨兵必须先持久建立，journal提交成功和恢复结果验证后才经过明确的持久解除流程移除；提交失败仍有哨兵阻止purge。
- 前置 journal/保护写失败，或 ENOSPC/EIO/fsync 失败：停止整次操作，不开始下一项；不能把系统错误套用“默认 skip 后继续”。
- add/发布已发生但 journal 提交失败：`interrupted/recovery_pending`，保留原件并停止后续项，报告真实注册与文件状态。
- 完成验证且成功记录持久提交才算 committed；释放备份失败另标 `cleanup_pending`，不算恢复失败，也不删批次内其它未完成项。
- 文件-only 恢复也保留原件直到复制、发布、验证与提交完成，不使用直接 rename 消耗唯一原件。

### 8.3 Git 与文件发布不能声称原子 no-clobber

- `git worktree add` 已写 common 注册；add 后失败不能统称“未开始”。记录实际新注册身份，不强制 reset/ref 回滚外部程序的变化。
- add 的分支占用检查不能保证实际 HEAD 等于计划 HEAD；add 后与发布前后都要检查实际 HEAD，变化则暂停，不能 reset 分支来凑计划。
- 禁止以普通 rename、exists检查、Git move成功返回或高层 cp参数作为原子 no-clobber 保证。若平台/对象类型没有可证明的发布方式，拒绝自动发布并保留 staging/原件。该能力是进入实现阶段的技术验证项，未通过不得降低契约。
- “其它 worktree 未被修改”指本工具没有写入它们，不能承诺原生并发程序没修改。
- 清理 staging/admin 时只处理通过 operationId、设备/inode与新注册身份核验的本工具资源；身份不明则留下诊断，不自动 prune，不递归删除未知目录。

### 8.4 --yes、suffix 与结果合同

- `--yes --on-conflict suffix` 仅解决原目标已存在这一问题：完整预检及目标验证后可转 READY。分支/身份/对象问题仍阻断，不能自动 detached。
- 生成的 suffix 也存在时默认 skip，不无限猜新路径。换路径必须明确选择并重新预检。
- 显式 `--item` 不存在、批次不唯一等属于 INVALID_ARGUMENT，非零返回，不报“成功恢复0项”。
- 顶层结果：completed / partial / cancelled / confirmation_required / failed / interrupted；逐项记录阶段以及实际目标、staging、新注册与错误码。
- 文件-only 结果单独标 `files_restored_registration_pending`，不能计为完整 worktree 恢复成功。旧已committed项保留成功，未开始项保留pending，不能宣称整批回滚。
- JSON 部分结果保留 data 且非零退出；不混入交互文字。

### 8.5 信任边界

- manifest/journal/实际batch目录校验：当前用户owner、私有权限、普通文件且单链接、大小上限、no-follow读取、读取前后inode一致。源/目标祖先和嵌套mount按明确支持范围验证。
- roots 来自可信当前配置或本次用户明确选择，manifest 里的 roots 只做记录，不能自证授权；manifest roots=`/` 不扩大恢复权限。
- 校验 itemId和源名唯一、保留名、重复源、路径穿越、大小写等价目标、父子目标、源目标互含及特殊文件/hardlink支持范围；跨卷同batchId以物理回收站身份+batchId区分，不能first-match选择。
- 同份可篡改manifest里的hash只能检验意外损坏，不证明真实性；私有权限也不能隔离恶意同UID进程，不宣称能防此攻击模型。
- Git命令之前先完成信任校验；bundle导入/验证在隔离安全环境进行，不执行存档config/hook/filter/fsmonitor。仓库身份关联和迁移凭据需在实现前明确，不能只凭URL相同。
- 旧批次缺原OID/身份/对象存档时不自动继承完整恢复保证；最多明确选择文件-only，默认跳过。

## 9. 补充验收与边界

增加以下测试：总确认期间purge改变批次须重新确认；第一项成功后等待问题仍有保护（包括崩溃解锁后）；journal/fsync/保护失败停止后续；add成功但发布/提交失败保持原件与可诊断注册；外部创建空目标或替换祖先时no-clobber或拒绝；--yes+suffix不能绕过分支占用；不存在item/跨卷同id/JSON partial/文件-only；manifest roots=/、hardlink/no-follow、伪造journal身份；同名不同仓库存档隔离。

当前修复按本契约实现，仍需独立复审和全仓验证后交付。支持范围以源码门禁为准：未知 filter/LFS、partial/sparse、嵌套挂载点、无法完整枚举或校验的数据 fail-closed。硬链接不再拒绝——产物条目使用粗粒度证据（结构摘要 + 条目数 + 字节数），worktree 仍用逐文件完整快照并记录 `nlink`。非 Linux 的快照挂载边界未验证，因此拒绝自动恢复，不宣称跨平台已验收。

目录与日志 fsync 的 fixture 失败测试不是实际断电测试；校验摘要只检测一致性，不是同 UID 恶意篡改的身份认证。成功/失败验证 scratch 仍作为审计保留，需人工确认后管理。所有 `.purging-*`/未知 payload/损坏清单保留并报告，不凭名称自动重试销毁。
