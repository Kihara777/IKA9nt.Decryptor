# ika9nt-unlock

[中文](README.md) ｜ [English](README.en.md) ｜ **日本語**

**IKA9nt.Encrypter** で暗号化された Unity AssetBundle を、ゲームを起動せず・インジェクションせず・本体を書き換えずに静的に復号します。

このリポジトリの旧プロジェクト（[`legacy/`](legacy/) を参照）の MelonLoader mod は**実行時**に動く方式でした。
ゲームに注入し、復号呼び出しをフックし、パスワードと `AREK.txt` をディスクに書き出します。
この方式は Unity のバージョン・IL2CPP バックエンド・インジェクタに敏感で、ゲームが更新されると壊れます。

本ツールは別の道を取ります。**必要なものはすべて生成物の中にあり、静的に読めば計算できる**のです。

```
$ node ika9nt-unlock.mjs unlock --game ./AldealRays_R18 --out ./decrypted
ゲーム: ./AldealRays_R18
StreamingAssets: ./AldealRays_R18/AldealRays_R18_Data/StreamingAssets/StandaloneWindows64
出力: ./decrypted
  [1/4] passCharacter len=195
  [2/4] data.unity3d から resources.assets を抽出 (12,801,040)
  [3/4] GUID 050b90b4462e4391b531c9f6a36b8051、8 個の label
  [3/4] Substring=0x181178e90（186 回、跨度 0x2242）、8 グループに分割
  ✓ -1441731759 [common]                    →  596,520,900 バイト
  ✓ -1651898362 [commonr18]                 →  311,181,437 バイト
  ✓ -167652920  [sceneresourcesextradefeat] →  676,012,998 バイト
  ✓ -330351619  [sceneresourcesbattle]      →  804,643,058 バイト
  ✓ 1208925433  [sceneresourcesextra]       →  515,373,584 バイト
  ✓ 1712697374  [sceneresourcestop]         →  238,200,537 バイト
  ✓ 66086011    [sceneresourcestitle]       →   60,597,830 バイト

[4/4] 復号 7 件、スキップ 0 件。
```

---

## 必要な環境

| 項目 | 要件 | 備考 |
|---|---|---|
| Node.js | **≥ 18**（`readBigInt64BE`、トップレベル `import`） | 24.x で動作確認 |
| binutils | `objdump` を提供 | `unlock` の逆アセンブル段階のみ。`scan` は不要 |
| ディスク | おおよそ「暗号文の総量 × 2」 | 入力は展開せず、出力は 1 ファイルずつ書き出すが、両方が同時に存在する |
| メモリ | 特別な要件なし | ストリーミング処理、常駐バッファ約 1 MB |

**プラットフォーム**：Node が動く場所ならどこでも（Linux / macOS / Windows）。`execFileSync('objdump', …)`
以外にプラットフォーム API は呼びません。

NixOS では一時的に `objdump` を借ります：

```bash
nix shell nixpkgs#binutils nixpkgs#nodejs --command node ika9nt-unlock.mjs unlock --game <ディレクトリ>
```

**Unity・.NET・Windows・ゲームが起動できる環境は不要です。**

---

## 使い方

### コマンド 1 本

```bash
node ika9nt-unlock.mjs unlock --game <ゲームのルート> [--out <出力先>] [--sa <StreamingAssets>]
```

| 引数 | 必須 | 意味 |
|---|---|---|
| `--game` | はい | ゲームのルート。`global-metadata.dat` / `GameAssembly.dll` / `data.unity3d` は自動で探します |
| `--out` | いいえ | 平文の出力先。既定は `<game>/decrypted` |
| `--sa` | いいえ | 自動検出に失敗したとき `StreamingAssets/StandaloneWindows64` を明示 |

復号した各ファイルは**検証されます**。先頭 4 バイトが `UnityFS` でなければスキップして計上し、終了コードは 1 です。

### まず下調べ

```bash
node ika9nt-unlock.mjs scan --game <ゲームのルート>
```

どのファイルが見つかったか、文字プールの長さ、GUID を表示します。何も変更しないので、本番前に経路を確認するのに向いています。

### 別途検証

```bash
node ika9nt-unlock.mjs verify --dir <出力先>
```

平文すべての `UnityFS` ヘッダを確認します。

---

## 入力はどう自動で見つかるか

これが「引数を貼らせるスクリプト」との違いです。**6 つの入力すべてが自前の判定基準を持っています。**

| 入力 | 入手元 | 判定基準（説明ではなく基準。外れることがある） |
|---|---|---|
| `passCharacter` | `global-metadata.dat` の文字列リテラル表（**UTF-8**、UTF-16 ではない） | 長さ 150–3000、全文字が一意、英数字とかなのみ → 実測で 1 件だけ一致 |
| `GUID` | `resources.assets` の `EncrypterKeyData` から 512 バイト以内 | 32 桁小文字 16 進が**ちょうど 1 個**。多くても少なくてもエラー（先頭一致で済ませない） |
| `Substring` のアドレス | `GameAssembly.dll` の逆アセンブル | `mov $imm,%edx` + `call` で繰り返し呼ばれる対象のうち、**呼び出し ≥100 回かつ呼び出し地点の跨度 <64 KB** のもの → バイナリ全体で唯一 |
| 各バンドルのパスワード長 | その呼び出し地点の間にある `call Array::new` | 即値が長さ。実測で `22,23,17,31,20,26,21,26` |
| ソルト | 暗号文の**ファイル名** | `/^-?\d+$/` に一致する項目 |

`resources.assets` がディスク上に無い場合、`data.unity3d`（UnityFS）から**対象を覆うブロックだけを伸長して**
ストリーミング抽出します。5.19 GB のアーカイブでもヘッダ 1 回と数回の read で済み、約 1 秒です。

---

## 対応付け：総当たりをやめた

以前の版は、各暗号文に対してすべてのパスワードを順に試し、「復号後の先頭が `UnityFS` であること」を判定に使っていた。動きはするが、このツールの趣旨とは逆で、ゲーム自身がやっているように**どのパスワードがどのバンドルを開けるかを知っている**べきだった。

いまは分かる。`resources.assets` の `EncrypterKeyData` は次の並びになっている：

```
"EncrypterKeyData"  GUID(32)  [4バイト詰め物] [int32 N] label x N
                               [int32 N]    (assetPath, int64 hash) x N
```

二つの配列は**同じ順序**なので、i 番目の label は i 番目の hash に対応する。`findLabels()` がこの表を読み、`hash -> password` が引けるようになるため、復号はすべて表引きになる。

表が噛み合わない場合（label 数とパスワード数が違う、または表から引いたパスワードで `UnityFS` にならない）にだけ総当たりへ退避し、その行には `试错匹配`（試行錯誤による一致）と明示する。**退路はあるが、黙って通ることはない。**

### 2026-11-09：退路を撤去した

パスワードを順に試すことはもうしません。順序は統計ではなく**厳密**です——label と password は同じ
`packages[i]` オブジェクトから、同じ `writer.Write` 一回で書き出されるので、コンパイル後は
`PasswordMap` の静的コンストラクタ内で**隣り合う二回の `Add`** になります。総当たりで一致させると、
「順序が違っていた」という最も表に出るべき事実を「解けた」に化けさせるだけでした。

対応付けは表引き一回きりです。三つの失敗にはそれぞれ名前があり、それぞれ失敗として数え、
**どれも残りのバンドルを止めません**：

| 状況 | 出力 | 意味 |
|---|---|---|
| 表にあり、開ける | `✓ <hash> [label] → n バイト` | 正常 |
| 表に無い | `✗ <hash>：この表に無い` | このファイル名になる label が存在しない |
| 表にあるが開けない | `✗ <hash>：パスワードで開けない（label \`x\` と組んだ…）` | 順序かパスワード自体が誤り |
| パスワード数 ≠ label 数 | `[3/5] パスワード N 件 ≠ label M 件 — 順序を推測しない` | 表そのものが壊れている |

失敗が一つでもあれば終了コードは 1 になり、開けなかった名前は一件ずつ表示されます

### `--allow-brute`：調査用のみ

既定では総当たりしません。`--allow-brute` を付けたときだけ総当たりに戻り、当たった行は必ず注記され、
必ず失敗として数えられ、終了コードは 1 のままです：

```
⚠ -1190579293：label `sceneresourcesevent` では開かないが、別のパスワードでは開ける — 順序が疑わしい
? 1712697374：表に無いが、総当たりで開けた — 表が不完全
```

`⚠` は「対応付けが誤り」、`?` は「行が欠けている」。どちらも**手がかりであり証拠ではありません**——
総当たりで救ったものが `✓` に混ざることはありません。——黙って通ることも、
ゴミを書き出すこともありません。

最後の一件は別に書きます。**表そのものが壊れているときは停止し、一件ずつ「パスワードが無い」と
報告はしません。** この二つは意味がまるで違います——前者は「表が壊れている」、後者は「これらの
ファイルにパスワードが無い」。混ぜると誤った方向へ誘導します。
（2026-11-09 実測：表が壊れているとき、以前は五点の `noEntry` を並べ、一つの根因を五つの独立故障に
見せかけていました。）

## AREK.txt との相互運用

```
--arek-out <path>   復号後に `label password hash` を書き出す（旧 mod と同じ形式）
--arek-in  <path>   そこからパスワードを読み、41 MB の逆アセンブルを省く
```

書き出したファイルには**平文パスワード**が入るため、パーミッションは 600。label が本物になったので、旧 mod やエディタ拡張からそのまま使える。

## 仕組み

暗号化は `SeekableAesStream` にあり、**ランダムアクセス可能な AES-CTR** です：

```
key       = PBKDF2-SHA1(password.Trim(), salt = UTF8(hash), 1000 回, 32 バイト)
keystream = AES-256-ECB( LE64(blockNumber) ‖ 0^8 )、blockNumber は 1 から
plain[i]  = cipher[i] XOR keystream[i % 16]
```

`salt` は**ファイル名**（の 10 進整数）なので、ソルトを探す必要はありません。

パスワードはアセット付属のエディタがビルド時に生成し、生成側と実行側は互いに逆演算です：

| 側 | コード | 式 |
|---|---|---|
| 生成 | `EncrypterEditor.cs` | `index = pool.IndexOf(pw[k]) + GUID[k]` を `Substring(index)` として出力 |
| 実行 | `EncrypterCore.cs` | `pw[k] = pool[(pool.IndexOf(temp[k]) − GUID[k]) mod 195]` |

`Substring(i)` は**1 文字だけ**返すので、`pool.IndexOf(temp[k])` はまさに `i mod 195` です。
したがって `Substring(i)` の即値・文字プール・GUID の 3 つで十分であり、
**どこにも推測は要らず、ゲームを動かす必要もありません。**

---

## 新旧パッケージの対照（過去の AREK から）

このリポジトリには 2024-12-01 のコミット `4daf548 "Delete encrypt keys"` があり、当時の AREK である
`AidealRays.txt` を削除している。それは **5 件**、現在の `EncrypterKeyData` は **8 件**。
三つの出所（旧 AREK・現在の KeyData・metadata の文字列リテラル）を並べると、各パッケージが
バージョン間でどう動いたかが見える：

```
label                       metadata  KeyData  旧AREK
common                         ○        ○        -
commonr18                      ○        ○        -
sceneresourcesbattle           ○        ○        ○
sceneresourcesevent            ○        ○        ○
sceneresourcesevent2           -        -        ○    ← 旧 AREK のみ
sceneresourcesextra            ○        ○        -
sceneresourcesextradefeat      ○        ○        -
sceneresourcestitle            ○        ○        ○
sceneresourcestop              ○        ○        ○
sceneresourcestopextra         ○        -        -     ← コードのみ
```

### 共通点

**hash は変わらない。** 両方に存在する 4 件は、新旧で hash が完全に一致する：

```
sceneresourcesevent     -1190579293
sceneresourcesbattle     -330351619
sceneresourcestitle       66086011
sceneresourcestop       1712697374
```

hash は**そのままソルト**（`GetSalt(label)` がその文字列を返す）なので、ソルトの生成方法は
バージョン間で安定している。

### 相違点

**1. パスワードはバージョンに依存する。** 旧 AREK のパスワードで現在の暗号文を復号すると
意味のないバイト列になる。したがって `--arek-in` で読んだパスワードは**そのビルド限り**で有効。

**2. 暗号化の範囲が広がった。** 2024-12 は 5 件、現在は 8 件。`common`、`commonr18`、
`sceneresourcesextra`、`sceneresourcesextradefeat` は後から加わったもの。

**3. 本体から外れたパッケージがある。** `sceneresourcesevent` は旧 AREK にパスワードがあり、
当時は本体に同梱されていた。現在も KeyData に宣言があり `level2` から参照されているが、
`StreamingAssets` にファイルが無い。Encrypter のマニュアルの DLC の節（DLC にする
アセットバンドルも StreamingAssets に出力されるため、対象のバンドルはビルド前後に
ゲームへ含めてはならない）にあるとおり、これは**意図的な除外**であって梱包漏れではない。

**4. コードにしか存在しない label がある。** `sceneresourcestopextra` は metadata の文字列
リテラルにあるが KeyData にも旧 AREK にも無く、ファイルも無い。残骸か、無効化された機能の
一部か——**現時点でどちらかを示す証拠は無い**。

### ツールへの影響

- `--arek-in` のパスワードはバージョン依存。復号に失敗したら、導出の誤りより先に AREK の
  期限切れを疑うこと。
- 「いくつ復号できたか」を固定値にしてはいけない。**KeyData の宣言数**と
  **`StreamingAssets` の実ファイル数**を比べ、その差が本当に欠けているもの。

## 既知の label / salt / パスワード一覧

**salt は暗号文のファイル名そのもの**です（`GetSalt(label)` が hash を文字列で返す）。これは試験した
すべてのバージョンで成り立ちます。下表は実測値で、各行は同じ判定を通っています——復号後の先頭 4 バイトが
`UnityFS` であること。

| バージョン（ビルド日） | metadata | 実装 | パスワード数 | 備考 |
|---|---|---|---|---|
| 支援特典 2212+（2022-12-28） | v24 | `Encrypter.Demo` | 1 | `sceneresourcesevent` のみ同梱 |
| 支援特典 2301（2023-01-31） | v24 | `Encrypter.Demo` | 1 | KeyData が通常位置に無い（下記） |
| 支援特典 2302（2023-02-25） | v24 | `Encrypter.Demo` | 1 | |
| 本編 1.0（2023-09-16） | v24 | `Encrypter.Demo` | 5 | |
| いちゃらぶ Extra v1.1.3（2025-01-10） | v24 | `Encrypter.Demo` | 6 | 6 件宣言、同梱 1 件（残りは DLC としてビルド時に除外） |
| 本編 2.2.2（2026-07-01） | v31 | フル版 | 8 | `passCharacter` + `Substring` による導出、平文ではない |

### salt は `label.GetHashCode()`

生成側はプラグインのソースで一行です：

```csharp
// Editor/Main/EncrypterEditor.cs
int hash = packages[p].packageList[i].label.GetHashCode();
reference.hash = hash;
```

`GetSalt(label)` はその hash を文字列にし、8 文字に満たなければ `'0'` で埋めます：

```csharp
salt = KeyData.reference[labelName].hash.ToString();
while (salt.Length < 8) salt += "0";
```

つまり **salt は label の関数であり、パスワードとは無関係**です。ここで再現しているのは .NET Framework /
Mono の `String.GetHashCode()` です——`h1 = h2 = 5381`、奇数位置 `h1 = h1*33 ^ c`、偶数位置も同様、
最後に `h1 + h2*1566083941`。Unity は Mono なので**決定的**です（プロセス単位のランダム種は
.NET Core 以降の話）。

既知の 6 組すべてが一致します：

```
sceneresourcesevent    -1190579293      sceneresourcestop       1712697374
sceneresourcesbattle    -330351619      sceneresourcesevent2    1999908157
sceneresourcestitle       66086011      sceneresourcesextra     1208925433
```

**これが意味すること：KeyData は必須ではなくなりました。** ファイル名は label から決まるので、
label が分かれば対応するファイルも分かります。逆に、計算した hash を実在のファイル名に突き合わせれば
label を逆引きできます——判定は**自己検証的**で、ランダムな文字列がある特定のファイル名に当たるのは
2⁻³² 程度です。支援特典 2301 は KeyData を一切同梱していませんが、これで唯一の label が
「総当たり」から「計算」になりました。

**境界を忘れないこと。** このアルゴリズムは Mono の実装に固定されています。ランタイムが変われば結果は
**全体がずれ、しかもエラーを出しません**。そこでツールは既知の label→hash 対で先に検証し
（`[2.5] salt model: ... matches all N records`）、食い違えば停止します——計算した salt で続行すると
「復号できない」が「間違って復号した」に変わるだけだからです。

### salt はバージョン安定、パスワードはそうではない

同じ label の hash はどのバージョンでも同じです。しかしパスワードはビルドごとに異なります。
最も分かりやすい証拠は `sceneresourcesevent`——salt は 4 つのバージョンで `-1190579293` ですが、
パスワードは 4 つとも別の文字列です。どれか一つを別バージョンに使うと、先頭 4 バイトは `UnityFS` に
なりません。

パスワードは純粋な乱数です：

```csharp
packages[i].password = GeneratePassword(12 + Random.Range(4, 20));   // 195 文字から 12〜31 文字
```

種もなく、label から導ける関係もありません。

### 既知の欠落

- **支援特典 2301 には KeyData がありません。** `resources.assets` にも `sharedassets0.assets` にも無く、
  `globalgamemanagers.assets` で当たるのは**型名表のクラス名**（`IKA9nt.Encrypter.dll` の隣）です。
  2026-11-09 に修正済み：判定を「文字列が現れるか」から「label と hash の組を完全に解析できるか」へ
  変え、KeyData が無い場合は `label.GetHashCode()` で処理します。
- **2.1 / 2.1.x / 2.2 / 2.2.1 のサンプルがありません。** 切り替わりは「1.9.x（v24/Demo）と
  2.2.2（v31/フル版）の間」までしか絞れません。
- **Extra v1.1.3 の 6 件の候補のうち、実ファイルがあるのは 1 件だけ**です。残り 5 件が DLC 除外分の
  ものかどうか、裏付ける証拠はありません。

### 三つの終状態

各暗号文は必ずこの三つのどれかになり、記号が何を直すべきかを示します：

| 記号 | 意味 | やること |
|---|---|---|
| `✓` | 対応が取れて復号できた | — |
| `?` | 対応は取れないが総当たりで救った（`--allow-brute`） | 表の行が欠けている、または表が構築されていない |
| `!` | ファイルは在るが、総当たりでも開けない | 表の中に開けるものがない |

`!` と `✗` は別物です。`✗` は**判定**（表が壊れている、パスワードが違う）で、
`!` は**情報が足りない**——ファイルは確かに在り、既知のどのパスワードでも開かない、という意味です。

## verify：復号結果が本当に正しいか

```
node ika9nt-unlock.mjs verify --dir <復号出力ディレクトリ>
```

UnityFS ファイルを**本当に読む**：ヘッダ、blocksInfo（LZ4 展開）、メンバ表。

**「ヘッダが UnityFS か」だけでは足りない**：その 8 バイトはファイル中で最も壊れにくい部分です。実測——
正常なファイルの 200 バイト目から 3000 バイトを 0 で埋めても、サイズは変わらずヘッダも無傷なので、
ヘッダ検査では何も分かりません。blocksInfo を実際に展開すれば `lz4 33651 != 36799` と即座に出ます。

判定は「すべて解析できること」：**一つでも失敗すれば失敗、終了コード 1**。空ディレクトリは
「測れていない」（終了コード 2）で、通過ではありません。

```

```
node ika9nt-unlock.mjs verify --self-test    # 判定基準そのものの判定
```

壊れたファイルをいくつか作り、`verify` が反応するかを一件ずつ確認します：空ファイル、magic のみ、
誤った magic、ヘッダは正しいが後がすべて 0。**一つでも食い違えば自己検査の失敗です。**

**変異テスト済み**：`inspectUnityFS` を常に成功で返すよう変えると、7 件中 6 件が即座に赤になります。

**半分しか覆っていません**：壊れたファイルが拒否されることは示しますが、正しいファイルが
通ることは示しません——本物の UnityFS のフィクスチャが必要で、サンプルは本リポジトリに
ありません。その方向は実際の復号出力に対して `verify` を走らせて担保します。

## 限界

はっきり書きます：

- **IKA9nt.Encrypter 専用**。別の暗号化方式では 基準がすべて成立せず、ツールは黙って壊れた物を出さずエラー終了します。
- **`objdump` が必要**。`unlock` は 41 MB の `GameAssembly.dll` を逆アセンブルします（約 6 秒）。`scan` は不要。
- **`EncrypterKeyData` の存在を仮定**。鍵リソースが無いゲームでは `findGuid` が明示的に失敗します。
- **UnityFS の内部は解析しません**。出力は標準 `UnityFS` です。中の SerializedFile / Texture2D は別のもの（AssetStudio、UABEA など）で読んでください。
- **無暗号マーカーは扱いません**。アセットは `@ThisAssetBundleisNoEncrypt` を付けられ、それらは元から平文なので一致せず「スキップ」に計上されます。
- **2 本目のゲームで検証していません**。基準は 1 サンプル（IL2CPP v31 / Unity 2022.3.62f2）から導きました。
  アドレスの決め打ちではなく構造的な基準なので他のゲームでも成立するはずですが、**その証拠はありません。**

---

## 多言語

進捗出力の言語は実行環境から自動で決まります：`--lang` > `IKA9NT_LANG` > システムの
`LC_ALL`/`LC_MESSAGES`/`LANG` > 英語。

```bash
node ika9nt-unlock.mjs unlock --game ./GameDir --lang ja
IKA9NT_LANG=zh node ika9nt-unlock.mjs scan --game ./GameDir
LANG=ja_JP.UTF-8 node ika9nt-unlock.mjs unlock --game ./GameDir
```

`zh` / `en` / `ja` に対応。**翻訳するのは人間向けの進捗出力のみ**で、JSON・フィールド名・
パス・エラーコードはそのままです。出力を解析するスクリプトは言語の影響を受けません。

明示的なロケールが無い場合は推測せず英語を使います。

## 構成

```
ika9nt-unlock.mjs      ツール本体（サードパーティ依存なし）
legacy/                旧プロジェクトの原本。参照用のみ
  Editor/              実行時復号に使われていた Unity エディタスクリプト
  MelonMod/            MelonLoader 注入方式の復号器
  README.previous.md   旧 README（AREK.txt の形式を記載）
  LICENSE.previous     旧ライセンス
```

`legacy/` は**メンテナンス対象外**です。`SeekableAesStream` の実装を知るための原典として残しています。

---

## ライセンス

[`LICENSE`](LICENSE) を参照。旧プロジェクト（`legacy/` 内）のライセンスは
[`legacy/LICENSE.previous`](legacy/LICENSE.previous) にあります。
