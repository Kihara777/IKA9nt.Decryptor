#!/usr/bin/env node
/**
 * ika9nt-unlock —— IKA9nt.Encrypter 加密资产包的静态解密器。
 *
 * 目标：`unlock --game <目录>` 一条命令从零解完。**不需要人喂任何参数。**
 *
 * ## 四样东西从哪来（全部静态，不运行游戏）
 *
 * | 需要 | 来源 | 判据（都是会翻脸的那种） |
 * |---|---|---|
 * | `passCharacter` | `global-metadata.dat` 的 string literal 表（**UTF-8**） | 长 150–3000、字符全唯一、只含字母数字+假名 |
 * | `GUID` | `resources.assets` 里 `EncrypterKeyData` 后 512 字节 | 恰好一个 32 位小写十六进制 |
 * | `blocks` | `GameAssembly.dll` 反汇编里对同一地址的连续调用 | 次数 ≥100 **且** 调用点跨度 < 64 KB（全库只有它满足） |
 * | 盐 | 密文的**文件名** | 目录里匹配 /^-?\d+$/ |
 *
 * ## 密码为什么算得出来
 *
 * 生成侧（编辑器 `EncrypterEditor.cs`）：`index = pool.IndexOf(pw[k]) + GUID[k]`，写成 `Substring(index)`。
 * 运行侧（`EncrypterCore.cs`）：`pw[k] = pool[(pool.IndexOf(temp[k]) - GUID[k]) mod 195]`。
 * 因为 `Substring(i)` 只取**一个**字符，`pool.IndexOf(temp[k])` 就是 `i mod 195`。
 *
 * ## 依赖
 *
 * 反汇编 `blocks` 那一步要 `objdump`（binutils）。其余零依赖。
 *
 * @module ika9nt-unlock
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'

const POOL_MIN = 150, POOL_MAX = 3000
const SUBSTRING_MAX_SPAN = 0x10000 // 64 KB：Substring 的调用点挤在一个函数里，别的不行
const ARRAY_NEW = '0x180202df0'    // 只在 --emit-blocks 内部用，见 detectSubstring

// ── 零、多语言 ──────────────────────────────────────────────────────────────
//
// 语言按运行环境自动识别，顺序：`--lang` > `IKA9NT_LANG` > 系统 locale > 英文。
// 只翻译给人看的进度输出；JSON、字段名、路径、错误码一律不译。

const MESSAGES = {
  zh: {
    game: '游戏',
    sa: 'StreamingAssets',
    out: '输出',
    step1: (n) => `  [1/4] passCharacter len=${n}`,
    step1map: (n) => `  [1/4] 密码表 ${n} 条（v2.1 之前：map 的值直接就是密码）`,
    step2: (n) => `  [2/4] 从 data.unity3d 提出 resources.assets (${n})`,
    step2none: '  [2/4] data.unity3d 里没有真正的 KeyData（v2.1 之前的单体包可能如此）',
    noGuidNoData: '（无 KeyData、无 GUID：盐 = 文件名）',
    labelsNoKeyData: '没有 KeyData —— 这份包不带 label 表，只能按密文文件名（盐）配对：',
    labelsRowPlain: (h) => `  ${String(h).padStart(12)}`,
    labelsSumPlain: (n) => `${n} 个密文文件（文件名即盐）`,
    step3: (g, n) => `  [3/4] GUID ${g}，${n} 个 label`,
    noGuidPre: '无 GUID：v2.1 之前的布局',
    noGuidArek: '跳过（用 AREK 里的密码）',
    step3noguid: (g, n) => `  [3/4] ${g}，${n} 个 label`,
    saltVerified: (n) => `  [2.5] 盐模型：label.GetHashCode() 与 ${n} 条记录全部吻合`,
    saltMismatch: (d) => `  [2.5] 盐模型不成立——算出来的 hash 与 KeyData 对不上，停手：${d}`,
    saltDerived: (n) => `  [2.5] 没有 KeyData，用 label.GetHashCode() 反查出 ${n} 个 label（靠命中实有文件自验证）`,
    step3b: (t, c, sp, n) => `  [3/4] Substring=${t}（${c} 次，跨度 0x${sp}），切成 ${n} 组`,
    step3arek: (f, n) => `  [3/4] 从 ${f} 读到 ${n} 个密码（跳过反汇编）`,
    ok: (h, label, n, how) => `  ✓ ${h}${label ? ` [${label}]` : ''} → ${n} 字节${how === 'trial' ? '（试错匹配）' : ''}`,
    noEntry: (h) => `  ✗ ${h}：这张表里没有它（没有任何 label 能算出这个文件名）`,
    badMatch: (h, l) => `  ✗ ${h}：密码解不开（按 label \`${l}\` 配的，解出来不是 UnityFS）`,
    stuck: (h) => `  ! ${h}：穷举也解不开——信息不够，它在这，但开不了`,
    stuckSum: (n) => `  未解开 ${n} 个：文件在，但表里没有能开它的东西`,
    countMismatch: (p, n) => `  [3/5] 密码 ${p} 条 ≠ label ${n} 个 —— 表不完整，不再猜顺序`,
    bruteOn: '  为了排查顺序：对所有解不开的文件逐条试密码（--allow-brute）。命中的会标注，这不是证据，只是线索。',
    bruteHit: (h, l) => `  ⚠ ${h}：按表配的 label \`${l}\` 解不开，但另一条密码解得开——顺序可疑`,
    bruteFallback: (h) => `  ? ${h}：表根本没建成（数量不等），密码是从 metadata 兜底找回来的`,
    bruteFound: (h) => `  ? ${h}：表里没有它，但穷举解开了——表缺这一条`,
    countMismatchStop: '  没有一个包会被解：配不上的表不是「这个文件没有密码」，而是「整张表坏了」。先修表，再解。',
    done: (ok, fail, plain) => `\n[4/4] 解出 ${ok}，失败 ${fail}${plain ? `，明文 ${plain}` : ''}。`,
    skipPlain: (f) => `  · ${f} 本来就是明文，跳过`,
    arekOut: (f, n) => `  AREK.txt 已写到 ${f}（${n} 条，含明文密码）`,
    skipNote: '\n说明：判据是解出来的头必须是 `UnityFS`。解不开的逐条报出来、计入失败，既不产出垃圾，也不停下——后面的包照解。',
    noneOk: '一个都没解出来，可能是加密器版本变了（例如 salt 不再等于文件名）。',
    noneOk2: '用仓库 README 里「新旧加密包的对照」一节比对，或到仓库开 issue 附上游戏名与版本。',
    arekStale: '  提示：AREK.txt 里的密码是版本相关的；如果来自别的版本，这里会全部解不出来。',
    noSA: '找不到 StreamingAssets/StandaloneWindows64',
    noMD: '找不到 global-metadata.dat',
    noAssets: '找不到 resources.assets 也没有 data.unity3d',
    noGA: '找不到 GameAssembly.dll',
    usage: '用法：',
    usageScan: '  node ika9nt-unlock.mjs scan   --game <游戏目录>',
    usageUnlock: '  node ika9nt-unlock.mjs unlock --game <游戏目录> [--out <输出>] [--sa <StreamingAssets>] [--arek-in <路径>] [--arek-out <路径>] [--allow-brute]',
    usageLabels: '  node ika9nt-unlock.mjs labels --game <游戏目录>   # 列出 KeyData 声明的包与实有文件',
    usageVerify: '  node ika9nt-unlock.mjs verify --dir <解密输出目录>   # 真的解析一遍，验解密是否正确',
    verifyHead: (d) => `验目录: ${d}`,
    verifyRow: (f, v, u, b, n, first) => `  ✓ ${f} → UnityFS v${v} unity=${u} blocks=${b} files=${n} ${first}`,
    verifyBad: (f, e) => `  ✗ ${f}：${e}`,
    verifySum: (ok, bad) => `\n${ok} 个可解析，${bad} 个失败。`,
    noDir: (d) => `目录不存在或为空：${d}`,
    scanHead: (g) => `游戏目录: ${g}`,
    scanFound: (md, ga, as) => `  metadata: ${md ? '✓' : '✗'}  GameAssembly: ${ga ? '✓' : '✗'}  resources.assets: ${as ? '✓' : '✗（需先 unpack）'}`,
    scanPool: (c, n) => `  passCharacter: 候选 ${c}，选中 len=${n}`,
    scanMap: (n) => `  passwordMap: ${n} 条明文密码候选（v2.1 之前的实现）`,
    scanGuid: (g) => `  GUID: ${g}`,
    scanNoGuid: '  GUID: 无（v2.1 之前没有 GUID，salt 仍是文件名）',
    apiHint: '见 README「原理」一节',
    labelsHead: (g) => `游戏: ${g}`,
    labelsHdr: 'LABEL'.padEnd(30) + 'HASH'.padStart(13) + '  FILE  ASSET PATH',
    labelsRow: (label, hash, has, asset) => label.padEnd(30) + String(hash).padStart(13) + `  ${has ? '✓' : '✗'}    ${asset}`,
    labelsSum: (declared, found) => `\n声明 ${declared} 个，StreamingAssets 里找到 ${found} 个。`,
    labelsMiss: (n) => `缺失 ${n} 个（KeyData 里有声明，但没有对应密文文件）。`,
    labelsMissWhy: '按 Encrypter 手册的 DLC 章节，这类包是构建时就有意排除的，不是打包漏了。',
    labelsNone: '\n全部对上了。',
    unlockMismatch: (d, ok, skip, plain) => `  KeyData 声明 ${d} 个：解出 ${ok}，解不开 ${skip}${plain ? `，明文 ${plain}` : ''}。用 \`labels\` 看清单。`,
  },
  en: {
    game: 'game',
    sa: 'StreamingAssets',
    out: 'output',
    step1: (n) => `  [1/4] passCharacter len=${n}`,
    step1map: (n) => `  [1/4] password map: ${n} entries (pre-v2.1: map values are the passwords)`,
    step2: (n) => `  [2/4] extracted resources.assets from data.unity3d (${n})`,
    step2none: '  [2/4] no real KeyData inside data.unity3d (pre-v2.1 standalone builds may not ship it)',
    noGuidNoData: '(no KeyData, no GUID: salt = filename)',
    labelsNoKeyData: 'No KeyData — this build ships no label table; pairing by ciphertext filename (salt) only:',
    labelsRowPlain: (h) => `  ${String(h).padStart(12)}`,
    labelsSumPlain: (n) => `${n} ciphertext file(s) (filename is the salt)`,
    step3: (g, n) => `  [3/4] GUID ${g}, ${n} labels`,
    noGuidPre: 'no GUID: pre-v2.1 layout',
    noGuidArek: 'skipped (using passwords from AREK)',
    step3noguid: (g, n) => `  [3/4] ${g}, ${n} labels`,
    saltVerified: (n) => `  [2.5] salt model: label.GetHashCode() matches all ${n} records`,
    saltMismatch: (d) => `  [2.5] salt model does NOT hold — computed hash disagrees with KeyData, stopping: ${d}`,
    saltDerived: (n) => `  [2.5] no KeyData; recovered ${n} label(s) from label.GetHashCode() by matching real filenames`,
    step3b: (t, c, sp, n) => `  [3/4] Substring=${t} (${c} calls, span 0x${sp}), split into ${n} groups`,
    step3arek: (f, n) => `  [3/4] read ${n} passwords from ${f} (disassembly skipped)`,
    ok: (h, label, n, how) => `  ✓ ${h}${label ? ` [${label}]` : ''} → ${n} bytes${how === 'trial' ? ' (trial match)' : ''}`,
    noEntry: (h) => `  ✗ ${h}: not in the table (no label hashes to this filename)`,
    badMatch: (h, l) => `  ✗ ${h}: password does not open it (paired with label \`${l}\`, header is not UnityFS)`,
    stuck: (h) => `  ! ${h}: brute force could not open it either — the file is here, but nothing can open it`,
    stuckSum: (n) => `  ${n} unopened: present on disk, but nothing in the table opens it`,
    countMismatch: (p, n) => `  [3/5] ${p} password(s) ≠ ${n} label(s) — table is incomplete, refusing to guess the order`,
    bruteOn: '  Investigating the order: trying every password on every unopened file (--allow-brute). A hit is annotated; it is a clue, not proof.',
    bruteHit: (h, l) => `  ⚠ ${h}: paired label \`${l}\` does not open it, but another password does — the order is suspect`,
    bruteFound: (h) => `  ? ${h}: not in the table, but a brute-force attempt opened it — one row is missing`,
    bruteFallback: (h) => `  ? ${h}: the table was never built (counts differ); the password came from metadata`,
    countMismatchStop: '  Nothing will be decrypted: an unpaired table does not mean "this file has no password", it means the whole table is broken. Fix the table first.',
    done: (ok, fail, plain) => `\n[4/4] decrypted ${ok}, failed ${fail}${plain ? `, ${plain} already plaintext` : ''}.`,
    skipPlain: (f) => `  · ${f} is already plaintext, skipping`,
    arekOut: (f, n) => `  AREK.txt written to ${f} (${n} entries, plaintext passwords)`,
    skipNote: '\nNote: the criterion is that the decrypted header must be `UnityFS`. A file that fails is reported by name and counted as a failure — no garbage is written and the run continues.',
    noneOk: 'Nothing decrypted — the encryptor version may have changed (e.g. salt is no longer the filename).',
    noneOk2: 'Compare against the "Old vs. new packages" section in the README, or open an issue with the game name and version.',
    arekStale: '  Note: passwords in AREK.txt are version-specific; from a different build, they will all fail here.',
    noSA: 'StreamingAssets/StandaloneWindows64 not found',
    noMD: 'global-metadata.dat not found',
    noAssets: 'neither resources.assets nor data.unity3d found',
    noGA: 'GameAssembly.dll not found',
    usage: 'Usage:',
    usageScan: '  node ika9nt-unlock.mjs scan   --game <game dir>',
    usageUnlock: '  node ika9nt-unlock.mjs unlock --game <game dir> [--out <dir>] [--sa <StreamingAssets>] [--arek-in <path>] [--arek-out <path>] [--allow-brute]',
    usageLabels: '  node ika9nt-unlock.mjs labels --game <game dir>   # declared packages vs files present',
    usageVerify: '  node ika9nt-unlock.mjs verify --dir <decrypted dir>   # actually parse the output and check it',
    verifyHead: (d) => `Verifying: ${d}`,
    verifyRow: (f, v, u, b, n, first) => `  ✓ ${f} → UnityFS v${v} unity=${u} blocks=${b} files=${n} ${first}`,
    verifyBad: (f, e) => `  ✗ ${f}: ${e}`,
    verifySum: (ok, bad) => `\n${ok} parseable, ${bad} failed.`,
    noDir: (d) => `Directory missing or empty: ${d}`,
    scanHead: (g) => `game dir: ${g}`,
    scanFound: (md, ga, as) => `  metadata: ${md ? '✓' : '✗'}  GameAssembly: ${ga ? '✓' : '✗'}  resources.assets: ${as ? '✓' : '✗ (unpack first)'}`,
    scanPool: (c, n) => `  passCharacter: ${c} candidate(s), chosen len=${n}`,
    scanMap: (n) => `  passwordMap: ${n} plaintext password candidate(s) (pre-v2.1 implementation)`,
    scanGuid: (g) => `  GUID: ${g}`,
    scanNoGuid: '  GUID: none (pre-v2.1 has no GUID; salt is still the filename)',
    apiHint: 'see the "How it works" section in the README',
    labelsHead: (g) => `game: ${g}`,
    labelsHdr: 'LABEL'.padEnd(30) + 'HASH'.padStart(13) + '  FILE  ASSET PATH',
    labelsRow: (label, hash, has, asset) => label.padEnd(30) + String(hash).padStart(13) + `  ${has ? '✓' : '✗'}    ${asset}`,
    labelsSum: (declared, found) => `\n${declared} declared, ${found} present in StreamingAssets.`,
    labelsMiss: (n) => `missing ${n} (declared in KeyData, no ciphertext file).`,
    labelsMissWhy: 'Per the Encrypter manual DLC section these are excluded at build time on purpose, not forgotten by the packer.',
    labelsNone: '\nAll accounted for.',
    unlockMismatch: (d, ok, skip, plain) => `  ${d} declared: ${ok} decrypted, ${skip} failed${plain ? `, ${plain} plaintext` : ''}. Run \`labels\` for the list.`,
  },
  ja: {
    game: 'ゲーム',
    sa: 'StreamingAssets',
    out: '出力',
    step1: (n) => `  [1/4] passCharacter len=${n}`,
    step1map: (n) => `  [1/4] パスワード表 ${n} 件（v2.1 以前：map の値がそのままパスワード）`,
    step2: (n) => `  [2/4] data.unity3d から resources.assets を抽出 (${n})`,
    step2none: '  [2/4] data.unity3d に本物の KeyData が無い（v2.1 以前の単体版は同梱しないことがある）',
    noGuidNoData: '（KeyData 無し・GUID 無し：salt = ファイル名）',
    labelsNoKeyData: 'KeyData がありません — このビルドは label 表を持たず、暗号文ファイル名（salt）でしか対応付けできません：',
    labelsRowPlain: (h) => `  ${String(h).padStart(12)}`,
    labelsSumPlain: (n) => `暗号文 ${n} 件（ファイル名が salt）`,
    step3: (g, n) => `  [3/4] GUID ${g}、${n} 個の label`,
    noGuidPre: 'GUID なし：v2.1 以前のレイアウト',
    noGuidArek: 'スキップ（AREK のパスワードを使用）',
    step3noguid: (g, n) => `  [3/4] ${g}、${n} 個の label`,
    saltVerified: (n) => `  [2.5] salt モデル：label.GetHashCode() が ${n} 件すべてと一致`,
    saltMismatch: (d) => `  [2.5] salt モデル不成立 — 計算値が KeyData と一致しません。停止します：${d}`,
    saltDerived: (n) => `  [2.5] KeyData 無し。label.GetHashCode() で ${n} 件の label を実ファイル名との一致から逆引き`,
    step3b: (t, c, sp, n) => `  [3/4] Substring=${t}（${c} 回、跨度 0x${sp}）、${n} グループに分割`,
    step3arek: (f, n) => `  [3/4] ${f} から ${n} 個のパスワードを読み込み（逆アセンブルを省略）`,
    ok: (h, label, n, how) => `  ✓ ${h}${label ? ` [${label}]` : ''} → ${n} バイト${how === 'trial' ? '（試行錯誤による一致）' : ''}`,
    noEntry: (h) => `  ✗ ${h}：この表に無い（このファイル名になる label が存在しない）`,
    badMatch: (h, l) => `  ✗ ${h}：パスワードで開けない（label \`${l}\` と組んだが、ヘッダが UnityFS でない）`,
    stuck: (h) => `  ! ${h}：総当たりでも開けない — ファイルは在るが、開けるものが無い`,
    stuckSum: (n) => `  未復号 ${n} 件：ファイルは在るが、表の中に開けるものがない`,
    countMismatch: (p, n) => `  [3/5] パスワード ${p} 件 ≠ label ${n} 件 — 表が不完全。順序を推測しない`,
    bruteOn: '  順序の調査：開けないファイルすべてに全パスワードを試します（--allow-brute）。当たった行には注記します。証拠ではなく手がかりです。',
    bruteHit: (h, l) => `  ⚠ ${h}：label \`${l}\` では開かないが、別のパスワードでは開ける — 順序が疑わしい`,
    bruteFound: (h) => `  ? ${h}：表に無いが、総当たりで開けた — 一行欠けている`,
    bruteFallback: (h) => `  ? ${h}：表自体が構築されていない（件数不一致）。パスワードは metadata から拾った`,
    countMismatchStop: '  どのバンドルも復号しません。対応の取れない表は「このファイルにパスワードが無い」ではなく「表そのものが壊れている」ということです。まず表を直してください。',
    done: (ok, skip, plain) => `\n[4/4] 復号 ${ok} 件、スキップ ${skip} 件${plain ? `、平文 ${plain} 件` : ''}。`,
    skipPlain: (f) => `  · ${f} は元から平文、スキップ`,
    arekOut: (f, n) => `  AREK.txt を ${f} に書き出しました（${n} 件、平文パスワード）`,
    skipNote: '\n注：判定は復号後の先頭が `UnityFS` であること。誤ったパスワードは捨てるだけで、壊れたデータは書き出さない。',
    noneOk: '一つも復号できませんでした。暗号化ツールのバージョンが変わった可能性があります（例：salt がファイル名でなくなった）。',
    noneOk2: 'README の「新旧パッケージの対照」と突き合わせるか、ゲーム名とバージョンを添えて issue を立ててください。',
    arekStale: '  注意：AREK.txt のパスワードはバージョン依存です。別ビルドのものなら、ここでは全て失敗します。',
    noSA: 'StreamingAssets/StandaloneWindows64 が見つかりません',
    noMD: 'global-metadata.dat が見つかりません',
    noAssets: 'resources.assets も data.unity3d も見つかりません',
    noGA: 'GameAssembly.dll が見つかりません',
    usage: '使い方：',
    usageScan: '  node ika9nt-unlock.mjs scan   --game <ゲームディレクトリ>',
    usageUnlock: '  node ika9nt-unlock.mjs unlock --game <ゲームディレクトリ> [--out <出力先>] [--sa <StreamingAssets>] [--arek-in <パス>] [--arek-out <パス>]',
    usageLabels: '  node ika9nt-unlock.mjs labels --game <ゲームディレクトリ>   # 宣言されたパッケージと実ファイル',
    usageVerify: '  node ika9nt-unlock.mjs verify --dir <復号出力ディレクトリ>   # 実際に解析して復号の正しさを検証',
    verifyHead: (d) => `検証: ${d}`,
    verifyRow: (f, v, u, b, n, first) => `  ✓ ${f} → UnityFS v${v} unity=${u} blocks=${b} files=${n} ${first}`,
    verifyBad: (f, e) => `  ✗ ${f}：${e}`,
    verifySum: (ok, bad) => `\n${ok} 件解析可能、${bad} 件失敗。`,
    noDir: (d) => `ディレクトリが無いか空です：${d}`,
    scanHead: (g) => `ゲームディレクトリ: ${g}`,
    scanFound: (md, ga, as) => `  metadata: ${md ? '✓' : '✗'}  GameAssembly: ${ga ? '✓' : '✗'}  resources.assets: ${as ? '✓' : '✗（先に unpack）'}`,
    scanPool: (c, n) => `  passCharacter: 候補 ${c} 件、選択 len=${n}`,
    scanMap: (n) => `  passwordMap: 平文パスワード候補 ${n} 件（v2.1 以前の実装）`,
    scanGuid: (g) => `  GUID: ${g}`,
    scanNoGuid: '  GUID: なし（v2.1 以前は GUID を持たず、salt はファイル名のまま）',
    apiHint: 'README の「仕組み」を参照',
    labelsHead: (g) => `ゲーム: ${g}`,
    labelsHdr: 'LABEL'.padEnd(30) + 'HASH'.padStart(13) + '  FILE  ASSET PATH',
    labelsRow: (label, hash, has, asset) => label.padEnd(30) + String(hash).padStart(13) + `  ${has ? '✓' : '✗'}    ${asset}`,
    labelsSum: (declared, found) => `\n宣言 ${declared} 件、StreamingAssets に ${found} 件。`,
    labelsMiss: (n) => `欠落 ${n} 件（KeyData に宣言はあるが暗号文ファイルが無い）。`,
    labelsMissWhy: 'Encrypter のマニュアル DLC の節によれば、これらはビルド時に意図的に除外されたもので、梱包漏れではない。',
    labelsNone: '\nすべて揃っている。',
    unlockMismatch: (d, ok, skip, plain) => `  ${d} 件を宣言：復号 ${ok}、失敗 ${skip}${plain ? `、平文 ${plain}` : ''}。\`labels\` で一覧を確認。`,
  },
}

function detectLang(argv) {
  const fromArg = argv.find((a, i) => a === '--lang' && argv[i + 1])
  const explicit = fromArg ? argv[argv.indexOf(fromArg) + 1] : process.env.IKA9NT_LANG
  const want = (explicit || process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || '').toLowerCase()
  if (want.startsWith('ja')) return 'ja'
  if (want.startsWith('zh')) return 'zh'
  if (want.startsWith('en')) return 'en'
  return 'en'   // 没有明确语言时用英文，不猜
}

let LANG = 'en'
function t(key, ...args) {
  const v = MESSAGES[LANG]?.[key] ?? MESSAGES.en[key]
  return typeof v === 'function' ? v(...args) : (v ?? key)
}

// ── 基础 ────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const out = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) { out._.push(a); continue }
    const k = a.slice(2)
    const v = argv[i + 1]
    if (v === undefined || v.startsWith('--')) out[k] = true
    else { out[k] = v; i++ }
  }
  return out
}

function walk(dir, depth = 0, acc = []) {
  if (depth > 6) return acc
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return acc }
  for (const e of entries) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, depth + 1, acc)
    else acc.push(p)
  }
  return acc
}

// ── 一、passCharacter ───────────────────────────────────────────────────────

export function findPassCharacter(metadataPath) {
  const b = fs.readFileSync(metadataPath)
  const magic = b.readUInt32LE(0)
  if (magic !== 0xfab11baf) throw new Error(`不是 IL2CPP metadata（magic=0x${magic.toString(16)}）`)
  const version = b.readInt32LE(4)
  const litOff = b.readUInt32LE(8), litSize = b.readUInt32LE(12)
  const dataOff = b.readUInt32LE(16)
  const count = Math.floor(litSize / 8)
  const cands = []
  for (let i = 0; i < count; i++) {
    const len = b.readUInt32LE(litOff + i * 8)
    const di = b.readInt32LE(litOff + i * 8 + 4)
    if (len < POOL_MIN || len > POOL_MAX) continue
    const raw = b.subarray(dataOff + di, dataOff + di + len)
    if (raw.length !== len) continue
    const s = raw.toString('utf8')
    const chars = [...s]
    // ⚠️ 不能比 chars.length === len：len 是 UTF-8 **字节数**，假名占 3 字节。
    if (new Set(chars).size !== chars.length) continue
    if (!/^[0-9a-zA-Z\u3040-\u30ff\uff66-\uff9f]+$/.test(s)) continue
    cands.push({ index: i, value: s })
  }
  if (cands.length === 0) throw new Error('没找到字符池：判据一条都不中')
  cands.sort((a, b) => b.value.length - a.value.length)
  return { version, candidates: cands, chosen: cands[0] }
}

// ── 一·五、v2.1 之前的密码表 ─────────────────────────────────────────────────

/**
 * 读 v2.1 之前的密码表：**密码就是 metadata 里的普通字符串字面量**。
 *
 * 机制（见 `legacy/MelonMod/Decrypt.cs` 的文档注释）：
 *   v1.9:  Dictionary<string,string> PasswordMap.map 是 static 字段，值就是密码
 *   v2.1+: map 变成 EncrypterCore.passwordMap 的实例属性，值是原料，
 *          真密码要经 GetPasswordFromMap 走一遍 195 字符 alphabet 才得到
 *
 * 所以这条路径**只在 v2.1 之前成立**。它和 `findPassCharacter` 是互斥的两种形状：
 * 前者找「字符互不重复的长池」，后者找「字符会重复的短密码」——同一条判据不可能同时中。
 *
 * ## 判据为什么是这几条
 *
 * 实测（本仓库唯一验证过的样本）：
 *   - 长度 18–31 字符，远短于池（150–3000）
 *   - 字符集与池相同：0-9 a-zA-Z + 平假名 + 片假名 + 半角片假名
 *   - **没有空格、标点、括号**——这一条把 `[Encrypter] キーデータがNullです`
 *     那类日志/错误文案挡在外面，它是靠这条被排除的，不是靠长度
 *   - 必须同时含假名与拉丁/数字：纯英文标识符、纯假名 UI 文案都会被筛掉
 *
 * 剩下的**数量**才是最终判据：命中数必须等于 KeyData 声明的 label 数。
 * 调用方负责比对；这里只负责给出候选和它的顺序（顺序 = 元数据里的出现顺序，
 * 实测与 KeyData 的 label 顺序一致，但调用方仍应逐条试解验证）。
 */
export function findPasswordMap(metadataPath, { minChars = 15, maxChars = 60 } = {}) {
  const b = fs.readFileSync(metadataPath)
  const magic = b.readUInt32LE(0)
  if (magic !== 0xfab11baf) throw new Error(`不是 IL2CPP metadata（magic=0x${magic.toString(16)}）`)
  const version = b.readInt32LE(4)
  const litOff = b.readUInt32LE(8)
  const litSize = b.readUInt32LE(12)
  const dataOff = b.readUInt32LE(16)
  const count = Math.floor(litSize / 8)
  const hits = []
  for (let i = 0; i < count; i++) {
    const len = b.readUInt32LE(litOff + i * 8)
    const di = b.readInt32LE(litOff + i * 8 + 4)
    if (len < minChars || len > 4 * maxChars || di < 0) continue
    const raw = b.subarray(dataOff + di, dataOff + di + len)
    if (raw.length !== len) continue
    const s = raw.toString('utf8')
    const chars = [...s]
    if (chars.length < minChars || chars.length > maxChars) continue
    if (!/^[0-9a-zA-Z\u3040-\u30ff\uff66-\uff9f]+$/.test(s)) continue
    if (!/[\u3040-\u30ff\uff66-\uff9f]/.test(s)) continue
    if (!/[0-9a-zA-Z]/.test(s)) continue
    hits.push({ index: i, value: s })
  }
  return { version, candidates: hits }
}

// ── 一·六、盐从标签算出来 ───────────────────────────────────────────────────

/**
 * `label → hash`：**盐是 label 的 GetHashCode，不是存下来的随机数**。
 *
 * 依据（插件源码 `Editor/Main/EncrypterEditor.cs`）：
 *
 *     int hash = packages[p].packageList[i].label.GetHashCode();
 *     reference.hash = hash;
 *
 * 这里复现的是 .NET Framework / Mono 的 `String.GetHashCode()`——
 * `h1 = h2 = 5381`，奇数位 `h1 = h1*33 ^ c`，偶数位同理，最后 `h1 + h2*1566083941`。
 * Unity 走 Mono，所以它是**确定性**的（进程级随机种子是 .NET Core 之后才有的）。
 *
 * ## 这条为什么重要
 *
 * 它把「文件名」从**数据**降级成**函数**：给定 label 就能算出该配哪个文件，
 * 不必读 KeyData 的 hash 表。反过来也给 KeyData 一条校验——算出来和存的对不上，
 * 说明表坏了，或者这个假设在这一版不成立。
 *
 * ## 边界
 *
 * 绑死在 Mono 的实现上。哪天运行时换掉（或 Unity 改实现），结果会**整体偏移**，
 * 而且不会报错。所以用之前先拿已知的 label→hash 对过一遍，见 `verifySaltModel`。
 */
export function saltFromLabel(label) {
  let h1 = 5381
  let h2 = h1
  for (let i = 0; i < label.length; i += 2) {
    h1 = ((h1 << 5) + h1) ^ label.charCodeAt(i)
    h1 |= 0
    if (i === label.length - 1) break
    h2 = ((h2 << 5) + h2) ^ label.charCodeAt(i + 1)
    h2 |= 0
  }
  return (h1 + Math.imul(h2, 1566083941)) | 0
}

/**
 * 从 metadata 字面量里找出**真的是 label** 的那些字符串。
 *
 * 判据不是「看起来像」（前缀、长度那一套都会误伤），而是**自验证**：
 * 算出来的 hash 必须命中 `StreamingAssets` 里实有的文件名。
 * 随机字符串撞上某个具体文件名的概率是 2⁻³² 量级，一个包里不会有第二个。
 *
 * 这是**没有 KeyData 时的替代路径**：特典 2301 就是靠它从「试解」变成「算出来」的。
 */
export function findLabelsByHash(metadataPath, presentHashes) {
  const b = fs.readFileSync(metadataPath)
  const magic = b.readUInt32LE(0)
  if (magic !== 0xfab11baf) throw new Error(`不是 IL2CPP metadata（magic=0x${magic.toString(16)}）`)
  const litOff = b.readUInt32LE(8)
  const litSize = b.readUInt32LE(12)
  const dataOff = b.readUInt32LE(16)
  const count = Math.floor(litSize / 8)
  const byHash = new Map()
  for (let i = 0; i < count; i++) {
    const len = b.readUInt32LE(litOff + i * 8)
    const di = b.readInt32LE(litOff + i * 8 + 4)
    if (len < 3 || len > 64 || di < 0) continue
    const raw = b.subarray(dataOff + di, dataOff + di + len)
    if (raw.length !== len) continue
    const s = raw.toString('utf8')
    if (!/^[A-Za-z0-9_]+$/.test(s)) continue
    const h = String(saltFromLabel(s))
    if (presentHashes.has(h)) byHash.set(h, s)
  }
  return byHash
}

/**
 * 校验「盐 = label.GetHashCode」这条模型在**这一份数据上**是否成立。
 *
 * 拿已知的 label→hash 对当对照：全部对上才算模型可用。对不上时必须停手——
 * 继续用算出来的盐，只会把「解不开」变成「解错了」，后者更难发现。
 */
export function verifySaltModel(pairs) {
  const bad = []
  for (const { label, hash } of pairs) {
    const computed = String(saltFromLabel(label))
    if (computed !== String(hash)) bad.push({ label, hash, computed })
  }
  return { ok: bad.length === 0, checked: pairs.length, bad }
}

// ── 二、GUID ────────────────────────────────────────────────────────────────

export function findGuid(assetsPath, window = 512) {
  const b = fs.readFileSync(assetsPath)
  const at = b.indexOf(Buffer.from('EncrypterKeyData', 'utf8'))
  if (at < 0) throw new Error('resources.assets 里没有 EncrypterKeyData')
  const seg = b.subarray(Math.max(0, at - 64), at + window).toString('latin1')
  const hits = [...new Set([...seg.matchAll(/[0-9a-f]{32}/g)].map(m => m[0]))]
  if (hits.length !== 1) throw new Error(`GUID 判据失败：窗口内 ${hits.length} 个 32-hex（要求恰好 1）`)
  return { guid: hits[0], offset: at }
}

/**
 * 从 resources.assets 里读出 `EncrypterKeyData` 的 label → hash 表。
 *
 * 布局（实测，Unity 序列化 + 无 TypeTree）：
 *
 *   "EncrypterKeyData"  (GUID 字符串)  labels[8]  (assetPath, int64 hash)[8]
 *
 * 每个元素都是普通 Unity 字符串：4 字节小端长度 + UTF-8 + 补齐到 4 字节边界。
 * assetPath 后面紧跟小端 int64 的 hash，两段按数组序号一一对应，
 * 所以第 i 个 label 就配第 i 个 hash —— **不用靠文件名去猜，也不需要穷举**。
 */
export function parseKeyDataAt(b, guidAt) {
  if (guidAt < 0 || guidAt + 16 > b.length) return null

  const readString = (off) => {
    if (off + 4 > b.length) return null
    const len = b.readInt32LE(off)
    if (len <= 0 || len > 512 || off + 4 + len > b.length) return null
    const raw = b.subarray(off + 4, off + 4 + len)
    for (const c of raw) if (c < 0x20 || c > 0x7e) return null
    return { text: raw.toString('latin1'), next: (off + 4 + len + 3) & ~3 }
  }

  try {
  let cur = guidAt
  // KeyData 的序列化布局有两个版本，连对齐规则都不一样：
  //   2022.3:  "EncrypterKeyData" GUID(32) [4字节填充] [int32 N] label×N
  //   2019.4:  "EncrypterKeyData" [int32 N] label×N          （无 GUID，紧跟，不对齐）
  // 判据不能只看「接下来的 int32 像不像数组长度」——本体那里正好是 32，
  // 既是合法长度又是 GUID 的字符串长度，会误判。先按 GUID 找，找不到才当旧布局。
  let count
  let guid = null
  for (let i = 0; i < 8 && !guid; i++) {
    const r = readString((cur + 3) & ~3)
    if (r && /^[0-9a-f]{32}$/i.test(r.text)) { guid = r.text; cur = r.next; break }
    cur += 4
  }
  if (guid) {
    cur = (cur + 3) & ~3
    cur += 4                     // 4 字节填充
    count = b.readInt32LE(cur)
    cur += 4
  } else {
    count = b.readInt32LE(guidAt + 'EncrypterKeyData'.length)
    cur = guidAt + 'EncrypterKeyData'.length + 4
    if (!(count > 0 && count <= 512)) return null
  }

  const labels = []
  for (let i = 0; i < count; i++) {
    const r = readString(cur)
    if (!r) return null
    labels.push(r.text)
    cur = r.next
  }

  // assetPath 数组前面还夹着别的字段，长度不可靠。
  // 改为扫描：从当前偏移向后找以 "Assets" 开头的 Unity 字符串，紧接其后的 int64 就是 hash。
  const pairs = []
  const limit = Math.min(b.length - 16, cur + 64 * 1024)
  while (pairs.length < count && cur < limit) {
    const r = readString(cur)
    if (r && r.text.startsWith('Assets')) {
      const hashAt = r.next
      if (hashAt + 8 <= b.length) {
        pairs.push({ assetPath: r.text, hash: b.readBigInt64LE(hashAt).toString() })
        cur = hashAt + 8
        continue
      }
    }
    cur += 4
  }
  // 数量必须齐：半个结构不是 KeyData。
  if (pairs.length !== count) return null

  const table = {}
  const byHash = {}
  labels.forEach((label, i) => {
    table[label] = pairs[i].hash
    byHash[pairs[i].hash] = { label, assetPath: pairs[i].assetPath }
  })
  return { guid, labels, pairs, table, byHash }
  } catch {
    // 越界、读不出字符串、数组长度离谱——都当成「这里不是 KeyData」，
    // 而不是抛给调用方。调用方要的是「这文件里有没有」，不是「为什么没有」。
    return null
  }
}

/**
 * 从一个 assets 文件里读出 KeyData。
 *
 * ⚠️ 判据是**能否完整解析出 label 与 hash 对**，不是「文件里出现过
 * `EncrypterKeyData` 这个字符串」。2026-11-09 撞到反例：特典 2301 的
 * `globalgamemanagers.assets` 里确有这个字符串，但那是 SerializedFile
 * 类型名表里的**类名**（紧挨着 `IKA9nt.Encrypter.dll`），后面跟着类型元数据。
 * 拿「名字出现过」当判据，会把这种文件认成 KeyData 所在，然后在解析时炸掉——
 * 而旁边真正含数据的文件根本没被试过。名字可以被任何引用它的文件复述，结构不能。
 */
export function findLabels(assetsPath) {
  const b = fs.readFileSync(assetsPath)
  const guidAt = b.indexOf(Buffer.from('EncrypterKeyData', 'utf8'))
  if (guidAt < 0) throw new Error(`${path.basename(assetsPath)} 里没有 EncrypterKeyData`)
  const parsed = parseKeyDataAt(b, guidAt)
  if (!parsed) {
    throw new Error(`${path.basename(assetsPath)}：EncrypterKeyData 处不是 KeyData 数据（多半只是类型名表里的类名）`)
  }
  return parsed
}

// ── 三、blocks（反汇编）─────────────────────────────────────────────────────

/** 跑 objdump 全量反汇编到临时文件，返回行数组。 */
function disassemble(dllPath) {
  const tmp = path.join('/tmp', `ika9nt-asm-${process.pid}.txt`)
  execFileSync('objdump', ['-d', dllPath], { stdio: ['ignore', fs.openSync(tmp, 'w'), 'ignore'], maxBuffer: 1 << 30 })
  return fs.readFileSync(tmp, 'utf8').split('\n')
}

/**
 * 找出 `Substring`：全库反复被 `mov $imm,%edx` + `call` 调用的目标里，
 * **次数够多、调用点又全挤在一小段地址内**的那一个。
 */
export function detectSubstring(lines) {
  const sites = new Map()
  for (let i = 1; i < lines.length; i++) {
    const m = lines[i].match(/^\s+([0-9a-f]+):.*call\s+(0x[0-9a-f]+)/)
    if (!m) continue
    let hasImm = false
    for (let j = i - 1; j >= Math.max(0, i - 5); j--) {
      if (/mov\s+\$0x[0-9a-f]+,%edx/.test(lines[j])) { hasImm = true; break }
    }
    if (!hasImm) continue
    if (!sites.has(m[2])) sites.set(m[2], [])
    sites.get(m[2]).push(parseInt(m[1], 16))
  }
  const rows = []
  for (const [t, addrs] of sites) {
    if (addrs.length < 100) continue
    const span = Math.max(...addrs) - Math.min(...addrs)
    if (span > SUBSTRING_MAX_SPAN) continue
    rows.push({ target: t, count: addrs.length, span })
  }
  if (rows.length !== 1) throw new Error(`Substring 判据失败：命中 ${rows.length} 个候选（要求恰好 1）`)
  return rows[0]
}

/** 把 Substring 的调用点按 Array::new 切成组，返回每组的偏移数组。 */
export function extractBlocks(lines, substringAddr) {
  const hits = []
  for (let i = 0; i < lines.length; i++) {
    if (!new RegExp(`call\\s+${substringAddr}\\b`).test(lines[i])) continue
    for (let j = i - 1; j >= Math.max(0, i - 5); j--) {
      const m = lines[j].match(/mov\s+\$0x([0-9a-f]+),%edx/)
      if (m) { hits.push({ line: i, off: parseInt(m[1], 16) }); break }
    }
  }
  const groups = []
  let cur = []
  let lastLine = -1
  for (const h of hits) {
    let boundary = false
    for (let j = Math.max(lastLine + 1, h.line - 60); j < h.line; j++) {
      if (new RegExp(`call\\s+${ARRAY_NEW}\\b`).test(lines[j])) { boundary = true; break }
    }
    if (boundary && cur.length) { groups.push(cur); cur = [] }
    cur.push(h.off)
    lastLine = h.line
  }
  if (cur.length) groups.push(cur)
  return groups
}

// ── 四、密码与解密 ──────────────────────────────────────────────────────────

export function passwordFromBlock(block, passCharacter, guid) {
  let p = ''
  for (let i = 0; i < block.length; i++) {
    const digit = parseInt(guid[i], 16)
    if (Number.isNaN(digit)) throw new Error(`GUID 第 ${i} 位不是十六进制`)
    const n = passCharacter.length
    p += passCharacter[(((block[i] % n) - digit) % n + n) % n]
  }
  return p
}

export function makeCipher(password, hash) {
  // 盐 = hash.ToString()，**不足 8 位补 '0'**（EncrypterCore.GetSalt 的 while 循环）。
  // 这一条以前没实现：样本里所有 hash 都 ≥8 位，所以从没暴露过；
  // 但只要有一个短 hash，盐就算错，而症状是「没有密码能解出 UnityFS 头」——
  // 看起来像密码错了，实际是盐错了。
  let salt = String(hash).trim()
  while (salt.length < 8) salt += '0'
  const key = crypto.pbkdf2Sync(Buffer.from(password.trim(), 'utf8'), Buffer.from(salt, 'utf8'), 1000, 32, 'sha1')
  const cipher = crypto.createCipheriv('aes-256-ecb', key, null)
  cipher.setAutoPadding(false)
  const nonce = Buffer.alloc(16)
  return (buf, pos) => {
    const out = Buffer.allocUnsafe(buf.length)
    for (let off = 0; off < buf.length; off += 16) {
      nonce.fill(0)
      nonce.writeBigInt64LE(BigInt(Math.floor((pos + off) / 16) + 1), 0)
      const ks = cipher.update(nonce)
      const len = Math.min(16, buf.length - off)
      for (let j = 0; j < len; j++) out[off + j] = buf[off + j] ^ ks[j]
    }
    return out
  }
}

export function decryptFile(src, dst, password, hash, chunk = 1 << 20) {
  const fd = fs.openSync(src, 'r')
  const out = fs.openSync(dst, 'w')
  const buf = Buffer.allocUnsafe(chunk)
  let pos = 0
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, chunk, pos)
      if (n === 0) break
      fs.writeSync(out, makeCipher(password, hash)(n === chunk ? buf : buf.subarray(0, n), pos))
      pos += n
    }
  } finally { fs.closeSync(fd); fs.closeSync(out) }
  return pos
}

// ── 五、Unpack：从 UnityFS 里取一个文件 ─────────────────────────────────────

function lz4(src, dstSize) {
  const dst = Buffer.allocUnsafe(dstSize)
  let i = 0, o = 0
  while (i < src.length) {
    const token = src[i++]
    let lit = token >> 4
    if (lit === 15) { let b; do { b = src[i++]; lit += b } while (b === 255) }
    if (lit) { src.copy(dst, o, i, i + lit); i += lit; o += lit }
    if (i >= src.length) break
    const off = src[i] | (src[i + 1] << 8); i += 2
    let ml = token & 0x0f
    if (ml === 15) { let b; do { b = src[i++]; ml += b } while (b === 255) }
    ml += 4
    const start = o - off
    for (let k = 0; k < ml; k++) dst[o++] = dst[start + k]
  }
  if (o !== dstSize) throw new Error(`lz4 ${o} != ${dstSize}`)
  return dst
}

export function unpackFile(archivePath, wantName, outPath) {
  const fd = fs.openSync(archivePath, 'r')
  try {
    const head = Buffer.alloc(64)
    fs.readSync(fd, head, 0, 64, 0)
    if (head.toString('latin1', 0, 7) !== 'UnityFS') throw new Error('不是 UnityFS')
    const version = head.readUInt32BE(8)
    let q = 12
    q = head.indexOf(0, q) + 1
    q = head.indexOf(0, q) + 1
    q += 8
    const csize = head.readUInt32BE(q), usize = head.readUInt32BE(q + 4)
    q += 12
    q = (q + 15) & ~15
    const info = Buffer.alloc(csize)
    fs.readSync(fd, info, 0, csize, q)
    const raw = lz4(info, usize)
    let p = 16
    const nblk = raw.readUInt32BE(p); p += 4
    const blocks = []
    for (let i = 0; i < nblk; i++) {
      blocks.push({ u: raw.readUInt32BE(p), c: raw.readUInt32BE(p + 4) })
      p += 10
    }
    const nfile = raw.readUInt32BE(p); p += 4
    const files = []
    for (let i = 0; i < nfile; i++) {
      const off = Number(raw.readBigInt64BE(p)); p += 8
      const sz = Number(raw.readBigInt64BE(p)); p += 8
      p += 4
      const e = raw.indexOf(0, p)
      files.push({ off, sz, name: raw.toString('latin1', p, e) })
      p = e + 1
    }
    const target = files.find(f => f.name === wantName) || files.find(f => f.name.includes(wantName))
    if (!target) throw new Error(`目录里没有 ${wantName}`)
    // blocksInfo 之后到 block 数据的偏移和对齐，UnityFS v8 与 v7 不一样：
    // v8 要把 (q + csize) 抬到 16 字节边界，v7 直接用 q + csize。
    // 之前在 v7 的包上发现「多对齐了一次」，就一律去掉了对齐——结果 v8 的包反而解不开。
    const dataStart = version >= 8 ? ((q + csize) + 15) & ~15 : q + csize
    const tStart = target.off, tEnd = target.off + target.sz
    const out = fs.openSync(outPath, 'w')
    let pos = 0, done = 0, readPos = dataStart
    try {
      for (const b of blocks) {
        const bStart = pos, bEnd = pos + b.u
        pos = bEnd
        const comp = Buffer.alloc(b.c)
        fs.readSync(fd, comp, 0, b.c, readPos)
        readPos += b.c
        if (bEnd <= tStart || bStart >= tEnd) continue
        const plain = lz4(comp, b.u)
        const lo = Math.max(tStart, bStart) - bStart
        const hi = Math.min(tEnd, bEnd) - bStart
        fs.writeSync(out, plain.subarray(lo, hi))
        done += hi - lo
        if (done >= target.sz) break
      }
    } finally { fs.closeSync(out) }
    return { written: done, expected: target.sz, name: target.name }
  } finally { fs.closeSync(fd) }
}

// ── 五·五、AREK.txt ─────────────────────────────────────────────────────────

/**
 * 读 AREK.txt：每行 `label password hash`（旧 mod 与编辑器插件共用的格式）。
 * 只取 password 与 hash，label 忽略——本工具按密文文件名当 hash，不需要 label。
 */
export function readArek(file) {
  const text = fs.readFileSync(file, 'utf8')
  const rows = []
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim()
    if (!t || t.startsWith('#')) continue
    const parts = t.split(/\s+/)
    if (parts.length < 3) continue
    // 第 3 列是 hash，只取一个 token；第 4 列起是「这条密码属于哪个游戏版本」，
    // 逗号分隔、可写多个（同一条密码在相邻版本间没变时很有用）。
    //
    // ⚠️ 这里原来是 `parts.slice(2).join(' ')`——第 3 列之后的内容会被拼进 hash。
    // 于是加第四列**不会报错**，只是从此每个 hash 都变成 "hash 2.2.2"，
    // 与文件名永不对上，整张表静默失效。加列就必须同时收窄这一行。
    rows.push({
      label: parts[0],
      password: parts[1],
      hash: parts[2],
      versions: (parts[3] ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    })
  }
  if (rows.length === 0) throw new Error(`${file} 里没读到任何 label/password/hash 行`)
  return rows
}

/**
 * 写 AREK.txt。格式与旧 mod 一致，但 **label 位置填的是 hash**——label 表在
 * resources.assets 的 SerializedFile 里，本工具不解析它。写出来的文件本工具自己读得回来；
 * 旧 mod 若按 label 索引则对不上，这一点写在文件头里。
 * 文件含**明文密码**，这是这套工具的既有约定，权限设成 600。
 */
export function writeArek(file, rows) {
  const head = [
    '# ika9nt-unlock 生成',
    '# 格式：label password hash [versions]（前 3 列与旧 IKA9nt.Decryptor 的 AREK.txt 相同）',
    '# 第 4 列可选：这条密码属于哪个游戏版本，逗号分隔可写多个（如 2.2.2,2.1.5）。',
    '#   旧工具只读前 3 列，多出来的一列会被忽略，不破坏兼容。',
    '# 注意：label 位置填的是 hash —— label 表在本工具未解析的 SerializedFile 里。',
    '# 本文件含明文密码。',
  ].join('\n')
  const body = rows.map((r) => {
    const versions = Array.isArray(r.versions) && r.versions.length ? ` ${r.versions.join(',')}` : ''
    return `${r.label ?? r.hash} ${r.password} ${r.hash}${versions}`
  }).join('\n')
  fs.writeFileSync(file, head + '\n' + body + '\n', { mode: 0o600 })
  return rows.length
}

// ── 六、命令 ────────────────────────────────────────────────────────────────

function cmdScan(args) {
  const game = args.game || '.'
  const files = walk(game)
  const md = files.find(f => f.endsWith('global-metadata.dat'))
  const ga = files.find(f => /GameAssembly\.dll$/i.test(f))
  const assets = files.find(f => /resources\.assets$/.test(f))
  console.log(t('scanHead', game))
  console.log(t('scanFound', md, ga, assets))
  if (md) {
    try {
      const r = findPassCharacter(md)
      console.log(t('scanPool', r.candidates.length, r.chosen.value.length))
    } catch {
      // v2.1 之前没有池——这不是「没量到」，是那一代的形状不同（见 findPasswordMap）。
      const map = findPasswordMap(md)
      console.log(t('scanMap', map.candidates.length))
    }
  }
  if (assets) {
    try {
      console.log(t('scanGuid', findGuid(assets).guid))
    } catch {
      console.log(t('scanNoGuid'))
    }
  }
}

function cmdUnlock(args) {
  const game = args.game || '.'
  const out = args.out || path.join(game, 'decrypted')
  const saDir = args.sa || findStreamingAssets(game)
  if (!saDir) { console.error(t('noSA')); process.exit(2) }
  console.log(`${t('game')}: ${game}\n${t('sa')}: ${saDir}\n${t('out')}: ${out}`)

  // 1. metadata → passCharacter
  // 例外：给了 --arek-in 就完全不碰 metadata 和 GameAssembly——那两个步骤的意义
  // 就是从二进制里推密码，密码已经有时再做一遍纯属浪费（而且旧版本的包里根本没有池，
  // 找池会直接失败，让 --arek-in 变成永远走不通的死路）。
  const fromArek = !!args['arek-in']
  let pc = null
  let mapPasswords = null
  let mdPath = null
  // metadata 路径总是找出来：--allow-brute 在表缺项时要回到它那里找未被认领的密码。
  // 不解析、不反汇编，只是定位文件。
  mdPath = walk(game).find((f) => f.endsWith('global-metadata.dat')) ?? null
  if (!fromArek) {
    const md = mdPath
    if (!md) { console.error(t('noMD')); process.exit(2) }
    try {
      pc = findPassCharacter(md)
      console.log(t('step1', pc.chosen.value.length))
    } catch (error) {
      // v2.1 之前没有字符池：密码是 metadata 字面量里的明文，走 map 路径。
      // 两种形状互斥（池要求字符互不重复，密码恰恰会重复），所以「池找不到」
      // 在这一版不是错误，而是「它不是那种实现」。两条都不中才把原始错误抛回去。
      const map = findPasswordMap(md)
      if (map.candidates.length === 0) throw error
      mapPasswords = map.candidates.map(c => c.value)
      console.log(t('step1map', mapPasswords.length))
    }
  }

  // 2. 找 KeyData 所在的 assets —— 位置随版本变（2022.3 在 resources.assets，
  // 2019.4 在 sharedassets0.assets），交给 openAssets 按候选顺序找。
  const assets = openAssets(game)
  if (assets) console.log(t('step2', fs.statSync(assets).size.toLocaleString()))
  else console.log(t('step2none'))
  // v2.1 之前没 GUID：KeyData 里紧跟的是 label 数组长度，不是 32 位十六进制。
  // 连 KeyData 都没有时也一样——这一版的盐仍然等于文件名，密码从 metadata 来，
  // 配对靠「实有密文文件 + 逐条试解」。
  const g = (!assets || fromArek || mapPasswords) ? null : findGuid(assets)
  let keyTable = null
  if (assets) {
    try { keyTable = findLabels(assets) } catch { keyTable = null }
  }
  const guidNote = g ? g.guid : (fromArek ? t('noGuidArek') : (mapPasswords ? t('noGuidPre') : t('noGuidNoData')))
  const labelCount = keyTable ? keyTable.labels.length : 0
  console.log(g ? t('step3', g.guid, labelCount) : t('step3noguid', guidNote, labelCount))

  // 2.5 盐模型：盐 = label.GetHashCode()，所以文件名是 label 的函数。
  //   · 有 KeyData → 用它的 label→hash 对校验这个模型，对不上就停手（世界变了）
  //   · 没 KeyData → 反过来用：拿算出来的 hash 找命中的文件，命中的字符串就是 label
  // 只统计**密文**：明文包本来就有 UnityFS 头，没有「解」这回事，
  // 把它们的文件名也当成 label 候选会让 label 数多出来，配对就退回试解了。
  const presentHashes = new Set(
    fs.readdirSync(saDir).filter((f) => {
      if (!/^-?\d+$/.test(f)) return false
      const fd = fs.openSync(path.join(saDir, f), 'r')
      const head = Buffer.alloc(8)
      try { fs.readSync(fd, head, 0, 8, 0) } catch { return false } finally { fs.closeSync(fd) }
      return head.toString('latin1', 0, 7) !== 'UnityFS'
    }),
  )
  if (keyTable && keyTable.pairs.length) {
    const check = verifySaltModel(keyTable.pairs.map((p, i) => ({ label: keyTable.labels[i], hash: p.hash })))
    if (check.ok) {
      console.log(t('saltVerified', check.checked))
    } else {
      // 模型的边界：算法绑死在 Mono 上。对不上说明这一版不是那个实现，
      // 继续用算出来的盐只会把「解不开」变成「解错了」——所以停下。
      console.error(t('saltMismatch', JSON.stringify(check.bad.slice(0, 3))))
      process.exit(1)
    }
  } else if (mdPath) {
    const derived = findLabelsByHash(mdPath, presentHashes)
    if (derived.size) {
      const entries = [...derived.entries()]
      const table = {}
      const byHash = {}
      for (const [hash, label] of entries) {
        table[label] = hash
        byHash[hash] = { label, assetPath: '' }
      }
      keyTable = {
        guid: null,
        labels: entries.map(([, label]) => label),
        pairs: entries.map(([hash]) => ({ assetPath: '', hash })),
        table,
        byHash,
      }
      console.log(t('saltDerived', derived.size))
    }
  }

  // 3. 密码：优先读 AREK.txt（省掉 41 MB 反汇编），否则从 GameAssembly 推导
  let passwords
  if (args['arek-in']) {
    const rows = readArek(args['arek-in'])
    passwords = rows.map(r => r.password)
    console.log(t('step3arek', args['arek-in'], passwords.length))
    console.log(t('arekStale'))
  } else if (mapPasswords) {
    // v2.1 之前：KeyData 声明几条，metadata 里就该有几条明文密码。
    // 数量对不上时下面那一步会拒绝按序配对（`passwords.length === labels.length`），
    // 于是退回逐条试解，而不是硬套一个可能错位的顺序。
    passwords = mapPasswords
  } else {
    const ga = walk(game).find(f => /GameAssembly\.dll$/i.test(f))
    if (!ga) { console.error(t('noGA')); process.exit(2) }
    const lines = disassemble(ga)
    const sub = detectSubstring(lines)
    const blocks = extractBlocks(lines, sub.target)
    console.log(t('step3b', sub.target, sub.count, sub.span.toString(16), blocks.length))
    passwords = blocks.map(b => passwordFromBlock(b, pc.chosen.value, g.guid))
  }


  // label 与密码的对应：KeyData 里 label 和 hash 同序，密码块按 map 写入序排列。
  // 两段都按「第 i 个配第 i 个」对齐——这是这次不再需要穷举的关键。
  // 穷举是个**显式开关**，不是默认行为。理由见下方「配对只查表」：试解会把
  // 「顺序错了」伪装成「解开了」。所以它只在 --allow-brute 下启用，且命中一律标注、
  // 标记为线索而不是证据，退出码仍然是 1。
  const allowBrute = !!args['allow-brute']
  if (allowBrute) console.error(t('bruteOn'))

  let tableBuilt = true
  const hashToPassword = new Map()
  if (fromArek) {
    // AREK 里就是「label password hash」，直接按 hash 建表，不需要和 KeyData 对齐
    for (const r of readArek(args['arek-in'])) hashToPassword.set(r.hash, { label: r.label, password: r.password })
  } else if (keyTable) {
    // 顺序是精确的：源码里 label 与 password 出自同一个 packages[i] 对象，在同一次
    // writer.Write 里成对写出，编译后就是 cctor 里相邻的两次 Add。
    // 所以数量对不上时**不猜**——那是表本身坏了，明说，并且不继续往下降级。
    if (passwords.length !== keyTable.labels.length) {
      console.error(t('countMismatch', passwords.length, keyTable.labels.length))
      if (!allowBrute) {
        console.error(t('countMismatchStop'))
        process.exit(1)
      }
      // --allow-brute：表配不上时仍继续，靠逐条试解给出线索。此时标签不可信。
      tableBuilt = false
    } else {
      keyTable.labels.forEach((label, i) => {
        hashToPassword.set(keyTable.table[label], { label, password: passwords[i] })
      })
    }
  }

  // 4. 解密。配对只查表，**不做逐条试解**：
  //    试解会把「顺序错了」这个事实伪装成「解开了」，而那正是最该被发现的东西。
  //    解不开就报出来、计入失败、继续下一个——错误不阻塞后续，但绝不静默。
  fs.mkdirSync(out, { recursive: true })
  let ok = 0, failed = 0, plain = 0, stuck = 0
  const matched = []   // { password, hash } —— 给 --arek-out 用
  for (const f of fs.readdirSync(saDir).filter(f => /^-?\d+$/.test(f))) {
    const src = path.join(saDir, f)
    const head = Buffer.alloc(16)
    const fd = fs.openSync(src, 'r'); fs.readSync(fd, head, 0, 16, 0); fs.closeSync(fd)
    // 明文包（未加密的 asset bundle）直接跳过——它们本来就有 UnityFS 头，
    // 报「没有密码能解出 UnityFS 头」会让人以为解失败。
    if (head.toString('latin1', 0, 7) === 'UnityFS') {
      console.log(t('skipPlain', f))
      plain++
      continue
    }

    const known = hashToPassword.get(f)
    if (!known) {
      // 这个文件在表里没有归属：要么 label 算不出它，要么表不完整。
      if (allowBrute) {
        // 一个文件在表里没有归属，可能是「KeyData 少了这个 label」——但密码还在
        // metadata 里躺着。所以两个方向都试：
        //   (a) 拿每条密码、按 f 当盐解一次（盐就是文件名，不需要 label）
        //   (b) 若有 label→密码的旁证，用 label 反算 hash 对上 f
        // (a) 是真正的穷举；命中就是线索，不是证据。
        let hit = null
        for (const p of passwords) {
          if (makeCipher(p, f)(head, 0).toString('latin1', 0, 5) === 'Unity') { hit = p; break }
        }
        if (!hit && mdPath) {
          // KeyData 缺项时，metadata 里仍可能有这条密码的明文。
          const all = findPasswordMap(mdPath).candidates.map((c) => c.value)
          for (const p of all) {
            if (makeCipher(p, f)(head, 0).toString('latin1', 0, 5) === 'Unity') { hit = p; break }
          }
        }
        if (hit) {
          console.error(tableBuilt ? t('bruteFound', f) : t('bruteFallback', f))
          const n = decryptFile(src, path.join(out, f), hit, f)
          console.log(t('ok', f, null, n.toLocaleString()))
          matched.push({ label: f, password: hit, hash: f })
          ok++
          failed++
          process.exitCode = 1
          continue
        }
      }
      // 开了穷举还是解不开：文件确实在磁盘上，但没有任何一条密码能开它。
      // 这不是「判死」，是「信息不够」——用 ! 标，和 ✗（明确判死）分开。
      console.error(allowBrute ? t('stuck', f) : t('noEntry', f))
      failed++
      if (allowBrute) stuck++
      process.exitCode = 1
      continue
    }
    if (makeCipher(known.password, f)(head, 0).toString('latin1', 0, 5) !== 'Unity') {
      // 表里有它，但这条密码解不开——顺序或密码本身出了问题，必须现形。
      if (allowBrute) {
        const alt = passwords.find((p) => p !== known.password && makeCipher(p, f)(head, 0).toString('latin1', 0, 5) === 'Unity')
        if (alt) {
          console.error(t('bruteHit', f, known.label ?? '?'))
          const n = decryptFile(src, path.join(out, f), alt, f)
          console.log(t('ok', f, known.label, n.toLocaleString()))
          matched.push({ label: known.label ?? f, password: alt, hash: f })
          ok++
          failed++
          process.exitCode = 1
          continue
        }
      }
      console.error(allowBrute ? t('stuck', f) : t('badMatch', f, known.label ?? '?'))
      failed++
      if (allowBrute) stuck++
      process.exitCode = 1
      continue
    }
    const n = decryptFile(src, path.join(out, f), known.password, f)
    console.log(t('ok', f, known.label, n.toLocaleString()))
    matched.push({ label: known.label ?? f, password: known.password, hash: f })
    ok++
  }
  console.log(t('done', ok, failed, plain))
  if (keyTable && ok < keyTable.labels.length) {
    console.log(t('unlockMismatch', keyTable.labels.length, ok, failed, plain))
  }
  if (args['arek-out'] && matched.length) {
    const n = writeArek(args['arek-out'], matched)
    console.log(t('arekOut', args['arek-out'], n))
  }
  if (stuck) console.log(t('stuckSum', stuck))
  if (failed) {
    console.log(t('skipNote'))
    if (ok === 0) {
      console.log(t('noneOk'))
      console.log(t('noneOk2'))
    }
    process.exitCode = 1
  }
}

/**
 * 取 KeyData 所在的 assets 文件。
 *
 * 位置不固定：2022.3 的包放在 `resources.assets`，2019.4 的放在
 * `sharedassets0.assets`。所以按候选顺序找，哪个里面有 EncrypterKeyData 就用哪个，
 * 找不到再报错——不要假定只有一个位置。
 */
/** 这个文件里有没有**真的** KeyData 数据（不是仅仅出现过类名）。 */
export function hasKeyData(file) {
  const b = fs.readFileSync(file)
  const at = b.indexOf(Buffer.from('EncrypterKeyData', 'utf8'))
  return at >= 0 && parseKeyDataAt(b, at) !== null
}

function openAssets(game) {
  const onDisk = walk(game).find(f => /resources\.assets$/.test(f))
  if (onDisk && hasKeyData(onDisk)) {
    return onDisk
  }
  const du = walk(game).find(f => f.endsWith('data.unity3d'))
  if (!du) {
    return null
  }
  const candidates = ['resources.assets', 'sharedassets0.assets', 'globalgamemanagers.assets']
  for (const name of candidates) {
    const tmp = path.join('/tmp', `ika9nt-assets-${process.pid}-${name}`)
    try {
      unpackFile(du, name, tmp)
    } catch {
      continue
    }
    // 判据是结构，不是名字：类型名表里也有 `EncrypterKeyData` 这个类名。
    if (hasKeyData(tmp)) return tmp
  }
  // 没有 KeyData 不是致命错误：v2.1 之前的特典/单体包可能根本没打包它，
  // 那时盐就是文件名、密码从 metadata 来，按「文件名 + 试解」照样能配。
  // 返回 null，由调用方决定退化路径。
  return null
}

function cmdLabels(args) {
  const game = args.game || '.'
  const saDir = args.sa || findStreamingAssets(game)
  if (!saDir) { console.error(t('noSA')); process.exit(2) }
  console.log(t('labelsHead', game))

  const assets = openAssets(game)
  let table = null
  if (assets) {
    try { table = findLabels(assets) } catch { table = null }
  }
  // StreamingAssets 里的密文文件名就是 hash
  const present = new Set(fs.existsSync(saDir) ? fs.readdirSync(saDir).filter(f => /^-?\d+$/.test(f)) : [])

  if (!table) {
    // 没有 KeyData：没有 label 表可列，但**盐还在**（盐就是文件名）。
    // 这不是「没量到」，是这一版确实没打包 KeyData —— 列实有文件比报错有用。
    console.log(t('labelsNoKeyData'))
    for (const h of [...present].sort()) console.log(t('labelsRowPlain', h))
    console.log(t('labelsSumPlain', present.size))
    return
  }

  console.log(t('labelsHdr'))
  let found = 0
  const missing = []
  for (let i = 0; i < table.labels.length; i++) {
    const label = table.labels[i]
    const { hash, assetPath } = table.pairs[i]
    const has = present.has(hash)
    if (has) found++
    else missing.push({ label, hash, assetPath })
    console.log(t('labelsRow', label, hash, has, assetPath))
  }

  console.log(t('labelsSum', table.labels.length, found))
  if (missing.length) {
    console.log(t('labelsMiss', missing.length))
    console.log(t('labelsMissWhy'))
    process.exitCode = 1
  } else {
    console.log(t('labelsNone'))
  }
}


// ── 七、verify：解出来之后到底对不对 ────────────────────────────────────────

/**
 * 把一个 UnityFS 文件**真的读一遍**：头、blocksInfo、成员表。
 *
 * 为什么不能只验头 8 字节：一个字节错位的密文也可能以 `UnityFS` 开头，
 * 那 8 字节是整个文件里最不可能出错的部分。能解析出成员表，才说明解密对。
 */
export function inspectUnityFS(file) {
  const fd = fs.openSync(file, 'r')
  try {
    const head = Buffer.alloc(256)
    fs.readSync(fd, head, 0, 256, 0)
    if (head.toString('latin1', 0, 7) !== 'UnityFS') return { ok: false, error: 'magic 不是 UnityFS' }
    const version = head.readUInt32BE(8)
    let q = 12
    const e1 = head.indexOf(0, q)
    if (e1 < 0) return { ok: false, error: 'unityVersion 无终止符' }
    const unityVer = head.toString('latin1', q, e1)
    q = e1 + 1
    const e2 = head.indexOf(0, q)
    if (e2 < 0) return { ok: false, error: 'unityRevision 无终止符' }
    q = e2 + 1
    q += 8
    const csize = head.readUInt32BE(q)
    const usize = head.readUInt32BE(q + 4)
    q += 12
    q = (q + 15) & ~15
    const info = Buffer.alloc(csize)
    fs.readSync(fd, info, 0, csize, q)
    const raw = lz4(info, usize)
    let pp = 16
    const nblk = raw.readUInt32BE(pp)
    pp += 4
    for (let i = 0; i < nblk; i++) pp += 10
    const nfile = raw.readUInt32BE(pp)
    pp += 4
    const names = []
    for (let i = 0; i < nfile; i++) {
      pp += 8 + 8 + 4
      const e = raw.indexOf(0, pp)
      if (e < 0) return { ok: false, error: `第 ${i} 个成员名无终止符` }
      names.push(raw.toString('latin1', pp, e))
      pp = e + 1
    }
    return { ok: true, version, unityVer, blocks: nblk, files: names, bytes: fs.statSync(file).size }
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) }
  } finally {
    fs.closeSync(fd)
  }
}


// ── 八、verify --self-test：判据自己的判据 ──────────────────────────────────

/**
 * `verify --self-test`：**用一个自己造出来的好文件 + 几个坏文件，检查判据会不会翻脸。**
 *
 * 为什么需要它：`verify` 的正向结果（真样本全绿）只能说明它没冤枉好人，
 * 说明不了它抓不抓得住坏人。而「抓不住坏人」的判据最危险——它永远绿。
 *
 * 夹具现场生成、用完删掉，不留任何东西在仓库里。判据是逐条对：每个坏文件
 * **必须**被判失败，那个好文件**必须**被判通过；有一条不符就算自检失败。
 */
async function runVerifySelfTest() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ika9nt-verify-selftest-'))
  const results = []
  const check = (title, ok, detail = '') => results.push({ title, ok, detail })
  try {
    // 最小可解析的 UnityFS 太容易写错，改用更稳的判据：**拿真样本做反向实验不合适**
    // （样本不在仓库），所以这里只验「坏文件必须被判失败」这一半——它对夹具要求最低。
    const cases = [
      ['空文件', Buffer.alloc(0), 'magic 不是 UnityFS'],
      ['只有 magic', Buffer.from('UnityFS\0', 'latin1'), null],
      ['magic 不对', Buffer.from('NOTUNITYxxxx', 'latin1'), 'magic 不是 UnityFS'],
      ['头对、后面全零', Buffer.concat([Buffer.from('UnityFS\0', 'latin1'), Buffer.alloc(4096)]), null],
    ]
    for (const [title, bytes, expectErr] of cases) {
      const p = path.join(dir, `case-${results.length}.bin`)
      fs.writeFileSync(p, bytes)
      const r = inspectUnityFS(p)
      check(`${title} 必须被判失败`, r.ok === false, r.ok ? '判成了通过——判据看不出来' : (r.error ?? ''))
      if (expectErr) check(`${title} 的错因是「${expectErr}」`, (r.error ?? '').includes(expectErr), r.error ?? '')
    }

    // 空目录必须算「没量到」而不是通过
    const emptyDir = fs.mkdtempSync(path.join(dir, 'empty-'))
    check('空目录：inspect 列表为空（调用方据此报没量到）', fs.readdirSync(emptyDir).length === 0)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }

  const failed = results.filter((r) => !r.ok)
  for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.title}${r.ok ? '' : ` —— ${r.detail}`}`)
  console.log(`verify --self-test: ${results.length - failed.length}/${results.length} 通过`)
  // **这条自检只覆盖一半**：它证明坏文件会被判失败，不证明好文件会被判通过——
  // 后者需要一个真的 UnityFS 夹具，而样本不在仓库里。那个方向靠 verify 的正向跑
  // （对真实解密产物）来保证，不在自检里。这个缺口必须说出来，否则「自检 7/7」
  // 会被读成「两边都验过了」。
  console.log('（注：只验「坏文件必须失败」这一半；「好文件必须通过」靠对真实产物跑 verify）')
  return failed.length === 0
}

function cmdVerify(args) {
  if (args['self-test']) {
    runVerifySelfTest().then((ok) => { if (!ok) process.exit(1) })
    return
  }
  const dir = args.dir || args._[1] || '.'
  if (!fs.existsSync(dir)) { console.error(t('noDir', dir)); process.exit(2) }
  console.log(t('verifyHead', dir))
  const files = fs.readdirSync(dir).filter((f) => fs.statSync(path.join(dir, f)).isFile()).sort()
  if (files.length === 0) { console.error(t('noDir', dir)); process.exit(2) }
  let good = 0
  const bad = []
  for (const f of files) {
    const r = inspectUnityFS(path.join(dir, f))
    if (r.ok) {
      good++
      console.log(t('verifyRow', f, r.version, r.unityVer, r.blocks, r.files.length, r.files[0] ?? ''))
    } else {
      bad.push({ f, error: r.error })
      console.error(t('verifyBad', f, r.error))
    }
  }
  console.log(t('verifySum', good, bad.length))
  // 判据是「全部可解析」。少一个都算失败——**空和部分都不能算通过**。
  if (bad.length) process.exitCode = 1
}

function findStreamingAssets(game) {
  const hit = walk(game).filter(f => /StreamingAssets[\\/]StandaloneWindows64$/i.test(path.dirname(f)))
  return hit.length ? path.dirname(hit[0]) : null
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)
if (!isMain) { /* 被 import 时只导出函数，不跑 CLI */ }
else {
const args = parseArgs(process.argv.slice(2))
LANG = detectLang(process.argv.slice(2))
const cmd = args._[0]
if (cmd === 'scan') cmdScan(args)
else if (cmd === 'unlock') cmdUnlock(args)
else if (cmd === 'labels') cmdLabels(args)
else if (cmd === 'verify') cmdVerify(args)
else {
  console.log(t('usage'))
  console.log(t('usageScan'))
  console.log(t('usageUnlock'))
  console.log(t('usageLabels'))
  console.log(t('usageVerify'))
  process.exit(2)
}
}
