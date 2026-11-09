# ika9nt-unlock

**中文** ｜ [English](README.en.md) ｜ [日本語](README.ja.md)


静态解密 **IKA9nt.Encrypter** 加密的 Unity AssetBundle，不运行游戏、不注入、不改主程序。

旧项目里那个 MelonLoader mod（见 [`legacy/`](legacy/)）的工作方式是**运行时**挂钩：注入游戏、拦下解密调用、把密码
连同 `AREK.txt` 一起写到磁盘。它对 Unity 版本、IL2CPP 后端、注入器都敏感——游戏一更新就容易失效。

这个工具走另一条路：**所有需要的东西都在产物里，静态读出来就能算**。

```
$ node ika9nt-unlock.mjs unlock --game ./AldealRays_R18 --out ./decrypted
游戏: ./AldealRays_R18
StreamingAssets: ./AldealRays_R18/AldealRays_R18_Data/StreamingAssets/StandaloneWindows64
输出: ./decrypted
  [1/4] passCharacter len=195
  [2/4] 从 data.unity3d 提出 resources.assets (12,801,040)
  [3/4] GUID 050b90b4462e4391b531c9f6a36b8051，8 个 label
  [3/4] Substring=0x181178e90（186 次，跨度 0x2242），切成 8 组
  ✓ -1441731759 [common]                    →  596,520,900 字节
  ✓ -1651898362 [commonr18]                 →  311,181,437 字节
  ✓ -167652920  [sceneresourcesextradefeat] →  676,012,998 字节
  ✓ -330351619  [sceneresourcesbattle]      →  804,643,058 字节
  ✓ 1208925433  [sceneresourcesextra]       →  515,373,584 字节
  ✓ 1712697374  [sceneresourcestop]         →  238,200,537 字节
  ✓ 66086011    [sceneresourcestitle]       →   60,597,830 字节

[4/4] 解出 7，跳过 0。
```

---

## 所需环境

| 项 | 要求 | 说明 |
|---|---|---|
| Node.js | **≥ 18**（用到 `readBigInt64BE`、顶层 `import`） | 实测 24.x |
| binutils | 提供 `objdump` | 只有 `unlock` 的反汇编那一步需要；`scan` 不需要 |
| 磁盘 | 约「密文总量 × 2」 | 输入不解包、输出逐个写，但两者同时存在 |
| 内存 | 无特殊要求 | 流式处理，常驻约 1 MB 缓冲 |

**平台**：任何能跑 Node 的地方（Linux / macOS / Windows）。工具本身不调用系统 API，只 `execFileSync('objdump', …)`。

NixOS 上临时取一个 `objdump`：

```bash
nix shell nixpkgs#binutils nixpkgs#nodejs --command node ika9nt-unlock.mjs unlock --game <目录>
```

**不需要** Unity、不需要 .NET、不需要 Windows、不需要游戏能跑起来。

---

## 使用方法

### 一条命令

```bash
node ika9nt-unlock.mjs unlock --game <游戏根目录> [--out <输出目录>] [--sa <StreamingAssets 目录>]
```

| 参数 | 必填 | 作用 |
|---|---|---|
| `--game` | 是 | 游戏根目录；工具会自己往下找 `global-metadata.dat`、`GameAssembly.dll`、`data.unity3d` |
| `--out` | 否 | 明文输出目录，默认 `<game>/decrypted` |
| `--sa` | 否 | 手动指定 `StreamingAssets/StandaloneWindows64`；自动找不到时用 |

解出来的每份明文都**验过头**：头 4 字节必须是 `UnityFS`。不是就跳过并计入「跳过」，退出码 1。

### 先探一下

```bash
node ika9nt-unlock.mjs scan --game <游戏根目录>
```

打印找到了哪些文件、字符池多长、GUID 是多少。不改任何东西，适合在真跑之前确认路径。

### 自己验一遍

```bash
node ika9nt-unlock.mjs verify --dir <输出目录>
```

对每份明文检查 `UnityFS` 头。

---

## 依赖是怎么被自动找到的

这是这个工具和「需要人喂参数的脚本」的区别：**六样输入全部自带判据**。

| 需要 | 来自 | 判据（判据本身会翻脸，不是描述） |
|---|---|---|
| `passCharacter` | `global-metadata.dat` 的 string literal 表（**UTF-8**，不是 UTF-16） | 长度 150–3000、字符全唯一、只由字母数字+假名组成 → 实测只命中 1 条 |
| `GUID` | `resources.assets` 里 `EncrypterKeyData` 之后 512 字节内 | 恰好 1 个 32 位小写十六进制串；多一个或少一个都报错而不是取第一个 |
| `Substring` 函数地址 | `GameAssembly.dll` 反汇编 | 被 `mov $imm,%edx` + `call` 反复调用的目标里，**次数 ≥100 且调用点跨度 <64 KB** 的那一个 → 全库唯一 |
| 每个 bundle 的密码长度 | 上述函数的调用点之间的 `call Array::new` | 立即数即长度；实测切成 `22,23,17,31,20,26,21,26` |
| **label → hash 对应** | `resources.assets` 里 `EncrypterKeyData` 的 `reference` 数组 | label 数组与 `(assetPath, int64 hash)` 数组**同序**，第 i 个配第 i 个 |
| 盐 | 密文的**文件名** | 目录里匹配 `/^-?\d+$/` 的条目 |

`resources.assets` 若不在磁盘上，工具会从 `data.unity3d`（UnityFS）里**流式只解开覆盖目标的那几个 block**——
5.19 GB 的包读一次头加几次 read 就够，约 1 秒。

---

## `labels`：先看清单，再决定要不要解

```bash
node ika9nt-unlock.mjs labels --game ./GameDir
```

```
LABEL                                  HASH  FILE  ASSET PATH
common                          -1441731759  ✓    Assets/AidealRaysCustom/Common
commonr18                       -1651898362  ✓    Assets/AidealRaysCustom/CommonR18
sceneresourcestop                1712697374  ✓    Assets/SceneResourcesTop
sceneresourcestitle                66086011  ✓    Assets/SceneResourcesTitle
sceneresourcesbattle             -330351619  ✓    Assets/SceneResourcesBattle
sceneresourcesevent             -1190579293  ✗    Assets/SceneResourcesEvent
sceneresourcesextra              1208925433  ✓    Assets/SceneResourcesExtra
sceneresourcesextradefeat        -167652920  ✓    Assets/SceneResourcesExtraDefeat

声明 8 个，StreamingAssets 里找到 7 个。
缺失 1 个（KeyData 里有声明，但没有对应密文文件）。
```

**一个 ✗ 就能看出「表里 8 个、目录里 7 个」**，不用解完才发现少一个。

`unlock` 结尾也会提这句。

### 两种 KeyData 布局

工具同时处理两个版本，判据是 `EncrypterKeyData` 之后能不能找到 32 位十六进制的 GUID：

| Unity | 布局 | GUID |
|---|---|---|
| 2022.3 | 类名 → GUID(32) → 4字节填充 → `[int32 N]` → label×N | 有 |
| 2019.4 | 类名 → `[int32 N]` → label×N | **无** |

不能拿「接下来的 int32 像不像数组长度」当判据——本体那里正好是 `32`，既是合法长度又是 GUID 的字符串长度，会误判。

同理 UnityFS 的 `dataStart` 也分版本：**v8 要把 `(q + csize)` 抬到 16 字节边界，v7 直接用**。之前在 v7 上发现「多对齐了一次」就一律去掉，结果 v8 反而解不开。

## 配对：不靠试错

早期版本对每个密文**逐个试**每个密码，用「解出来的头必须是 `UnityFS`」当判据。这能用，但不符合这个工具的初衷——它应该像游戏自己那样，**知道哪个密码配哪个包**。

现在可以了。`EncrypterKeyData` 在 `resources.assets` 里的布局是：

```
"EncrypterKeyData"  GUID(32)  [4字节填充] [int32 N] label × N
                              ... [int32 N] (assetPath, int64 hash) × N
```

两段数组**同序**，所以第 i 个 label 就配第 i 个 hash，`findLabels()` 把这张表读出来之后，`hash → password` 就直接查得到，解密的每一步都用「按表」而不是「试错」。

只有在表对不上时（label 数与密码数不等，或按表解不出 `UnityFS` 头）才退回逐个试，并且会在那一行明确标出「试错匹配」——**退路存在，但不静默**。

### 2026-11-09：退路已移除

不再试解。顺序是**精确**的，不是统计出来的：label 与 password 出自源码里同一个 `packages[i]` 对象，
在同一次 `writer.Write` 里成对写出——

```csharp
writer.Write(string.Concat("{\"", packages[i].label, "\",", temp, "}"));
```

编译后就是 `PasswordMap` 静态构造里**相邻的两次 `Add`**。而试解只会把「顺序错了」伪装成「解开了」，
那正是最该被发现的东西。

所以配对只查一次表，三种失败各自有名字、各自计一次失败，**都不阻塞后面的包**：

| 情况 | 输出 | 含义 |
|---|---|---|
| 表里有、密码解得开 | `✓ <hash> [label] → n 字节` | 正常 |
| 表里没有这个文件 | `✗ <hash>：这张表里没有它` | 没有任何 label 能算出这个文件名 |
| 表里有、但密码解不开 | `✗ <hash>：密码解不开（按 label \`x\` 配的…）` | 顺序或密码本身出了问题 |
| 密码数 ≠ label 数 | `[3/5] 密码 N 条 ≠ label M 个 —— 表不完整，不再猜顺序` | 表本身坏了 |

任何一条失败都会让退出码变成 1，而且**解不开的名字逐条打出来**——不静默，也不产出垃圾。

### `--allow-brute`：只在排查时用

默认不试解。加 `--allow-brute` 才回到穷举，而且**命中的一律标注、一律仍计失败、退出码仍是 1**：

```
⚠ -1190579293：按表配的 label `sceneresourcesevent` 解不开，但另一条密码解得开——顺序可疑
? 1712697374：表里没有它，但穷举解开了——表不完整
```

`⚠` 说的是「配对错了」，`?` 说的是「表少了一条」。两者都是**线索，不是证据**——救回来的东西不会混进 `✓`。

第二种情形会回到 metadata 找那些「没被任何 label 认领」的密码，所以 `--arek-in` 也仍然需要 metadata 在场
（只定位文件，不解析、不反汇编）。

最后一类要单独说：**整张表坏的时候它停下，而不是逐个报「没有密码」。** 这两句话差得很远——
前者说「我的表坏了」，后者说「这些文件本来就没密码」。混在一起会把人引到错的方向。
（2026-11-09 实测：表坏时原先会连着报五条 `noEntry`，把根因伪装成了五个独立故障。）

## AREK.txt 互操作

```
--arek-out <path>   解完后写出 `label password hash`（与旧 mod 的 AREK.txt 同格式）
--arek-in  <path>   直接读密码，跳过 41 MB 反汇编那一步
```

写出的文件**含明文密码**，权限设 600。因为 label 现在是真的，旧 mod 和编辑器插件都能直接用。


## 原理

加密在 `SeekableAesStream` 里，是一套**可随机访问的 AES-CTR**：

```
key       = PBKDF2-SHA1(password.Trim(), salt = UTF8(hash), 1000 轮, 32 字节)
keystream = AES-256-ECB( LE64(blockNumber) ‖ 0^8 )，blockNumber 从 1 起
plain[i]  = cipher[i] XOR keystream[i % 16]
```

其中 `salt` 就是**密文的文件名**（那个十进制整数），所以盐根本不用找。

密码由资产包自带的编辑器在构建时生成，生成侧和运行侧互为逆运算：

| 侧 | 代码 | 公式 |
|---|---|---|
| 生成 | `EncrypterEditor.cs` | `index = pool.IndexOf(pw[k]) + GUID[k]`，写出 `Substring(index)` |
| 运行 | `EncrypterCore.cs` | `pw[k] = pool[(pool.IndexOf(temp[k]) − GUID[k]) mod 195]` |

因为 `Substring(i)` 只取**一个字符**，`pool.IndexOf(temp[k])` 恰好就是 `i mod 195`。
于是「代码里那组 `Substring(i)` 的立即数 + 字符池 + GUID」三者就足以还原密码——
**没有一处需要猜，也没有一处需要运行游戏。**

---

## 新旧加密包的对照（据 2024-12 的历史 AREK）

这个仓库在 2024-12-01 有一笔提交 `4daf548 "Delete encrypt keys"`，删掉过一份 `AidealRays.txt`。
那份文件是当时版本的 AREK，只有 **5 条**；当前 KeyData 是 **8 条**。把三方（旧 AREK、当前 KeyData、
metadata 字面量）摆在一起看，能看出几个包在版本之间的位置变化：

```
label                       metadata  KeyData  旧AREK
common                         ✓        ✓       ·
commonr18                      ✓        ✓       ·
sceneresourcesbattle           ✓        ✓       ✓
sceneresourcesevent            ✓        ✓       ✓
sceneresourcesevent2           ·        ·       ✓    ← 只在旧 AREK
sceneresourcesextra            ✓        ✓       ·
sceneresourcesextradefeat      ✓        ✓       ·
sceneresourcestitle            ✓        ✓       ✓
sceneresourcestop              ✓        ✓       ✓
sceneresourcestopextra         ✓        ·       ·    ← 只在代码里
```

### 共同点

**hash 没变。** 四个跨版本都存在的包，hash 在新旧两边完全一致：

```
sceneresourcesevent     -1190579293
sceneresourcesbattle     -330351619
sceneresourcestitle       66086011
sceneresourcestop       1712697374
```

hash 就是**盐**（`GetSalt(label)` 返回它的字符串形式），所以盐的生成方式在各版本间是稳定的。

### 不同点

**一、密码不是版本稳定的。** 拿旧 AREK 里的密码去解当前版本的密文，解出来是乱码：

```
sceneresourcesbattle   "!sùR|..."   ❌ 不是 UnityFS
sceneresourcestitle    ",,x«}0Á..." ❌
sceneresourcestop      "j3V3ÈÀWÙl..." ❌
```

所以 `--arek-in` 读进来的密码**只在它自己那一版有效**，跨版本就得重新推导。

**二、加密覆盖的范围在扩大。** 2024-12 只加密了 5 个（四个 scene 包 + Event），
现在 8 个——`common`、`commonr18`、`sceneresourcesextra`、`sceneresourcesextradefeat`
都是后来纳入的。旧版的 `common` 系列当时应该是未加密的。

**三、有包被移出本体。** `sceneresourcesevent` 在旧 AREK 里有密码，说明当年它随本体发布；
现在它有 KeyData 声明、`level2` 也引用它，但 `StreamingAssets` 里没有文件。
按 Encrypter 手册的 DLC 章节（"asset bundles that are to be made into DLC are also output to
StreamingAssets, so the target asset bundle must not be included in the game before or after the
build"），这类包是**构建时就有意排除**的，不是漏打。

**四、有个 label 只活在代码里。** `sceneresourcestopextra` 出现在 metadata 字面量中，
但既不在 KeyData、也不在旧 AREK，`StreamingAssets` 里自然也没有。它要么是遗留引用，
要么属于一个未启用的功能——**目前没有任何证据能区分这两种可能**。

### 对工具的影响

- `--arek-in` 读到的密码是**版本相关**的；解不出来时优先怀疑 AREK 过期，而不是密码推导错了。
- 判断「解出几个算正常」不能写死数字，要拿 **KeyData 声明的条数** 和 **`StreamingAssets` 实有文件数** 对比，
  两者的差额才是真正缺失的包。

## 已知的 label / 盐 / 密码对照表

**盐就是密文文件名**（`GetSalt(label)` 返回 hash 的字符串形式），这一条在**所有已知版本里都成立**。
下面这张表是实测值，每一条都经过「解出来头 4 字节是 `UnityFS`」这一道判据——

| 版本（打包日期） | metadata | 加密器实现 | 密码条数 | 说明 |
|---|---|---|---|---|
| 特典 2212+（2022-12-28） | v24 | `Encrypter.Demo` | 1 | 只有 `sceneresourcesevent` 一个包 |
| 特典 2301（2023-01-31） | v24 | `Encrypter.Demo` | 1 | KeyData 不在标准位置，见下 |
| 特典 2302（2023-02-25） | v24 | `Encrypter.Demo` | 1 | |
| 本编 1.0（2023-09-16） | v24 | `Encrypter.Demo` | 5 | |
| いちゃらぶ Extra v1.1.3（2025-01-10） | v24 | `Encrypter.Demo` | 6 | 声明 6 个，只随包发布 1 个（其余是 DLC 构建期排除） |
| 本编 2.2.2（2026-07-01） | v31 | 完整版 | 8 | 走 `passCharacter` + `Substring` 推导，不是明文 |

### 盐不是随机数，是 `label.GetHashCode()`

插件源码里的生成逻辑只有一行：

```csharp
// Editor/Main/EncrypterEditor.cs
int hash = packages[p].packageList[i].label.GetHashCode();
reference.hash = hash;
```

`GetSalt(label)` 运行时做的事，就是把这个 hash 转成字符串、不足 8 位补 `'0'`：

```csharp
salt = KeyData.reference[labelName].hash.ToString();
while (salt.Length < 8) salt += "0";
```

所以**盐是 label 的函数，与密码无关**。复现的是 .NET Framework / Mono 的 `String.GetHashCode()`
——`h1 = h2 = 5381`，奇数位 `h1 = h1*33 ^ c`、偶数位同理，最后 `h1 + h2*1566083941`。
Unity 走 Mono，所以它是**确定性**的（进程级随机种子是 .NET Core 之后才有的）。

六个已知对全部吻合：

```
sceneresourcesevent    -1190579293      sceneresourcestop       1712697374
sceneresourcesbattle    -330351619      sceneresourcesevent2    1999908157
sceneresourcestitle       66086011      sceneresourcesextra     1208925433
```

**这条的意义：KeyData 不再是必需品。** 文件名既然由 label 算出，那么给定 label 就知道该配哪个文件；
反过来，拿算出来的 hash 去命中实有文件名，命中的字符串就是 label——判据是**自验证**的
（随机字符串撞上某个具体文件名是 2⁻³² 量级）。特典 2301 没有 KeyData，就是靠这条路从「试解」变成「算出来」的。

**它的边界必须记住**：这个算法绑死在 Mono 的实现上。哪天运行时换掉，结果会**整体偏移且不报错**。
所以工具用之前先拿已知的 label→hash 对校验一遍（`[2.5] salt model: ... matches all N records`），
对不上就停手退出——继续用算出来的盐，只会把「解不开」变成「解错了」。

### 盐跨版本稳定，密码不跨版本

同一个 label 在不同版本里 hash 完全相同：

```
sceneresourcesevent    -1190579293
sceneresourcesbattle    -330351619
sceneresourcestitle       66086011
sceneresourcestop       1712697374
```

**但密码每版都不一样。** 最直接的证据：`sceneresourcesevent` 的盐在四个版本里都是 `-1190579293`，
而它的密码是四条互不相同的字符串——用任何一条去解别的版本，头四字节都不是 `UnityFS`。

```
特典2212+  きUbあｲサｵﾍなユうるﾅつwワﾌコj04Yﾋラﾅﾝンてラﾈｿ
特典2302   ｸチセは1テヲKこﾛXニユ5いい
本编 1.0   ソメKコきｦンﾒﾖｸすユヘﾈsNｷんjxﾈそTふへるケチNキ
```

所以 **AREK 里的第四列（版本）不是装饰**：同一个 hash 可能对应多版密码，靠版本列才能判断哪条该用。

### 两代实现的判别（工具现在会自动选）

| | v2.1 之前（Demo / v24） | v2.1 之后（v31） |
|---|---|---|
| `PasswordMap.map` | **static** 字段 | `EncrypterCore.passwordMap` 的 **instance** 属性 |
| map 的值 | **就是密码** | 原料，要经 `GetPasswordFromMap` 推导 |
| 密码在二进制里的形状 | metadata 字面量里的明文，18–31 字符 | 由 195 字符池 + `Substring` 立即数反推 |
| 判据 | 字面量命中数 == KeyData 声明数 | 池：长 150–3000、字符互不重复 |

**两种形状互斥**：池要求字符互不重复，而真密码恰恰会重复（`ﾈ`、`ﾘ` 都出现过两次）。
早期版本把密码找漏，就是因为拿池的判据去找密码——一条过严的判据，让整张表变成一个「不可能是池」的沉默堆。

### 已经知道的缺口

- ~~特典 2301 的 KeyData 找不到~~ —— **2026-11-09 已修**。它的 `resources.assets` 与
  `sharedassets0.assets` 里都没有 KeyData，而 `globalgamemanagers.assets` 里那处命中是
  **类型名表**里的类名（紧挨着 `IKA9nt.Encrypter.dll`），不是数据对象。
  `openAssets` 的判据已从「文件里出现过这个字符串」收紧为**「能否完整解析出 label 与 hash 对」**
  ——名字可以被任何引用它的文件复述，结构不能。没有 KeyData 时用 `label.GetHashCode()`
  反查出 label，再按表配对，实测该包 1/1。
- **2.1 / 2.1.x / 2.2 / 2.2.1 没有样本**，无法确认换代发生在哪一版。
  已知的两端是 1.9.x（v24 / Demo）与 2.2.2（v31 / 完整版）。
- **Extra v1.1.3 的 6 条候选里只有 1 条对应实有文件**；其余 5 条是否属于那些「被 DLC 排除」的包，
  没有证据可以确认。

## 配对：只查表，不试解

label 与 password 出自源码里同一个 `packages[i]` 对象，在同一次 `writer.Write` 里成对写出：

```csharp
writer.Write(string.Concat("{\"", packages[i].label, "\",", temp, "}"));
```

编译后就是 `PasswordMap` 的静态构造里**相邻的两次 `Add`**。顺序是精确的，不是统计出来的。

既然精确，就没必要再试解——**试解只会把「顺序错了」伪装成「解开了」**，而那正是最该被发现的东西。
所以配对只查一次表，三种失败各自有名字，各自计一次失败，**都不阻塞后面的包**：

| 情况 | 输出 | 含义 |
|---|---|---|
| 表里有、密码解得开 | `✓ <hash> [label] → n 字节` | 正常 |
| 表里没有这个文件 | `✗ <hash>：这张表里没有它` | 没有任何 label 能算出这个文件名 |
| 表里有、但密码解不开 | `✗ <hash>：密码解不开（按 label \`x\` 配的…）` | 顺序或密码本身出了问题 |
| 密码数 ≠ label 数 | `[3/5] 密码 N 条 ≠ label M 个 —— 表不完整，不再猜顺序` | 表本身坏了 |

任何一条失败都会让退出码变成 1，而且**解不开的名字逐条打出来**——不静默，也不产出垃圾。

### 三种终态

每个密文最终只会落进三种之一，标记不同，修法也不同：

| 标记 | 含义 | 该做什么 |
|---|---|---|
| `✓` | 配对成立，解出来了 | — |
| `?` | 配对不成立，靠穷举救回来（`--allow-brute`） | 表缺一行，或表根本没建 |
| `!` | 文件在，但穷举也解不开——信息不够 | 表里没有能开它的东西 |

`!` 和 `✗` 是两回事：`✗` 是**明确判死**（表坏、密码错），`!` 是**信息不够**——
文件确实在磁盘上，只是没有任何一条已知密码能开它。前者该修，后者该去找更多信息。

## verify：解出来之后到底对不对

```
node ika9nt-unlock.mjs verify --dir <解密输出目录>
```

它把一个 UnityFS 文件**真的读一遍**：头、blocksInfo（LZ4 解压）、成员表。

**为什么不只验「头是 UnityFS」**：那 8 字节是整个文件里最不可能出错的部分。实测——把一个正常文件的第 200 字节起写 3000 个 0，文件大小不变、头也完好，**光看头完全看不出来**。而真的解一遍 blocksInfo，它会立刻报 `lz4 33651 != 36799`。

判据是「全部可解析」：**少一个都算失败，退出码 1**。空目录算没量到（退出码 2），不算通过。

| 输入 | 结果 |
|---|---|
| 正常解密产物 | `✓ <hash> → UnityFS v7 unity=5.x.x blocks=6638 files=3 CAB-…` |
| 截断 | `✗ … lz4 19742 != 36799` |
| 中间被改坏 | `✗ … lz4 33651 != 36799` |
| 不是 UnityFS | `✗ … magic 不是 UnityFS` |

```

```
node ika9nt-unlock.mjs verify --self-test    # 判据自己的判据
```

自检造几个坏文件，逐条检查 `verify` 会不会翻脸：空文件、只有 magic、magic 不对、
头对但后面全零。**有一条不符就算自检失败。**

**变异测试过**：把 `inspectUnityFS` 改成永远返回成功，7 条里有 6 条立刻翻红。

**它只覆盖一半**：证明坏文件会被判失败，**不证明好文件会被判通过**——后者需要一个真的
UnityFS 夹具，而样本不在仓库里。那个方向靠对真实解密产物跑 `verify` 来保证。

## 边界

说清楚它做不到什么：

- **只处理 IKA9nt.Encrypter**。换一个加密方案，那几样判据全部不成立，工具会报错退出，不会静默解出错东西。
- **需要 `objdump`**。`unlock` 那一步要反汇编 41 MB 的 `GameAssembly.dll`（约 6 秒）。`scan` 不需要。
- **假设 `EncrypterKeyData` 存在**。如果游戏根本没生成密钥资源，`findGuid` 会明确报错。
- **不解 UnityFS 内部**。输出的 `UnityFS` 是标准格式，里面的 SerializedFile / Texture2D 要用别的东西读（AssetStudio、UABEA 等）。
- **不处理免加密标记**。资产包支持给某些 bundle 打 `@ThisAssetBundleisNoEncrypt`，那种包本来就没加密，不会被匹配到，会算进「跳过」。
- **没有在第二个游戏上验证过**。判据是从这一个样本（IL2CPP v31 / Unity 2022.3.62f2）推出来的；
  换游戏大概率仍然成立（因为判据是结构性的，不是硬编码地址），但**这一点我没有证据**。

---

## 旧项目的 MelonMod 也支持 v2.1+

`legacy/MelonMod/` 里那个注入式解密器，经过 [#3](https://github.com/Kihara777/IKA9nt.Decryptor/pull/3)（@OmaruKoma）的改动后，
在 v2.1+ 的游戏上也能用了。和静态工具的区别在于它仍然是运行时注入，需要游戏跑得起来。

v2.1 改了什么：

- `PasswordMap.map` 从 **static** 变成 `EncrypterCore.passwordMap` 后面的 **instance** 属性
- `map` 的值**不再是密码**，是原料；真密码要经 `EncrypterCore.GetPasswordFromMap(out password, label)` 推导，
  中间经过一个 195 字符的 alphabet（`0-9a-zA-Z` + 平假名 + 片假名 + 半角片假名）
- 盐来自 `EncrypterCore.GetSalt(label)`——实测就是 hash 的字符串形式，所以「密文文件名即盐」在 v2.1 仍然成立
- `SeekableAesStream` 本身没变

**这也是静态工具能工作的原因**：`ika9nt-unlock.mjs` 从一开始走的就是「从 `Substring` 立即数反推密码」这条路，
那正是 v2.1 的机制，只是当时不知道它叫 v2.1。

## 多语言

进度输出按运行环境自动选语言：`--lang` > `IKA9NT_LANG` > 系统 `LC_ALL`/`LC_MESSAGES`/`LANG` > 英文。

```bash
node ika9nt-unlock.mjs unlock --game ./GameDir --lang ja
IKA9NT_LANG=zh node ika9nt-unlock.mjs scan --game ./GameDir
LANG=ja_JP.UTF-8 node ika9nt-unlock.mjs unlock --game ./GameDir
```

支持 `zh` / `en` / `ja`。**只翻译给人看的进度输出**——JSON、字段名、路径、错误码一律不译，
所以脚本解析输出时不受语言影响。

没有明确语言时用英文，不猜。

## 目录

```
ika9nt-unlock.mjs      工具本体（零第三方依赖）
legacy/                旧版本（运行时注入式）的原始内容，仅作参考
  Editor/              运行时解密用的 Unity 编辑器脚本
  MelonMod/            MelonLoader 注入式解密器
  README.previous.md   旧版 README（含 AREK.txt 格式说明）
  LICENSE.previous    旧版许可证
```

`legacy/` 里的东西**不再维护**，保留它是因为它是理解 `SeekableAesStream` 实现的原始出处。

---

## 许可证

见 [`LICENSE`](LICENSE)。旧项目部分（`legacy/`）的许可证见 [`legacy/LICENSE.previous`](legacy/LICENSE.previous)。
