# ika9nt-unlock

[中文](README.md) ｜ **English** ｜ [日本語](README.ja.md)

Statically decrypt Unity AssetBundles encrypted by **IKA9nt.Encrypter** — without running the game, without injection, without touching the main executable.

The previous MelonLoader mod in this repository (see [`legacy/`](legacy/)) worked **at runtime**: inject into the game,
hook the decryption call, dump the password and an `AREK.txt` to disk. That approach is sensitive to the Unity version,
the IL2CPP backend, and the injector — it breaks as soon as the game updates.

This tool takes another route: **everything needed already lives in the shipped files.** Read them statically and compute.

```
$ node ika9nt-unlock.mjs unlock --game ./AldealRays_R18 --out ./decrypted
game: ./AldealRays_R18
StreamingAssets: ./AldealRays_R18/AldealRays_R18_Data/StreamingAssets/StandaloneWindows64
output: ./decrypted
  [1/4] passCharacter len=195
  [2/4] extracted resources.assets from data.unity3d (12,801,040)
  [3/4] GUID 050b90b4462e4391b531c9f6a36b8051, 8 labels
  [3/4] Substring=0x181178e90 (186 calls, span 0x2242), split into 8 groups
  ✓ -1441731759 [common]                    →  596,520,900 bytes
  ✓ -1651898362 [commonr18]                 →  311,181,437 bytes
  ✓ -167652920  [sceneresourcesextradefeat] →  676,012,998 bytes
  ✓ -330351619  [sceneresourcesbattle]      →  804,643,058 bytes
  ✓ 1208925433  [sceneresourcesextra]       →  515,373,584 bytes
  ✓ 1712697374  [sceneresourcestop]         →  238,200,537 bytes
  ✓ 66086011    [sceneresourcestitle]       →   60,597,830 bytes

[4/4] decrypted 7, skipped 0.
```

---

## Requirements

| Item | Requirement | Notes |
|---|---|---|
| Node.js | **≥ 18** (`readBigInt64BE`, top-level `import`) | tested on 24.x |
| binutils | provides `objdump` | only needed by the disassembly step of `unlock`; `scan` does not need it |
| Disk | roughly "total ciphertext × 2" | input is not unpacked, output is written file by file, but both exist at once |
| Memory | no special requirement | streaming, ~1 MB resident buffer |

**Platform**: anything that runs Node (Linux / macOS / Windows). The tool calls no platform APIs except
`execFileSync('objdump', …)`.

On NixOS, borrow an `objdump` on the fly:

```bash
nix shell nixpkgs#binutils nixpkgs#nodejs --command node ika9nt-unlock.mjs unlock --game <dir>
```

**You do not need** Unity, .NET, Windows, or a runnable copy of the game.

---

## Usage

### One command

```bash
node ika9nt-unlock.mjs unlock --game <game root> [--out <output dir>] [--sa <StreamingAssets dir>]
```

| Flag | Required | Meaning |
|---|---|---|
| `--game` | yes | game root; the tool locates `global-metadata.dat`, `GameAssembly.dll`, `data.unity3d` itself |
| `--out` | no | plaintext output directory, defaults to `<game>/decrypted` |
| `--sa` | no | manually specify `StreamingAssets/StandaloneWindows64` when auto-discovery fails |

Every decrypted file is **verified**: the first four bytes must be `UnityFS`. Otherwise it is skipped and
counted, and the exit code is 1.

### Probe first

```bash
node ika9nt-unlock.mjs scan --game <game root>
```

Prints which files were found, the pool length, and the GUID. Changes nothing — good for confirming paths
before the real run.

### Verify separately

```bash
node ika9nt-unlock.mjs verify --dir <output dir>
```

Checks the `UnityFS` header of every plaintext file.

---

## How the inputs are found

This is what separates the tool from a script that makes you paste parameters: **all six inputs carry their
own criteria.**

| Input | Source | Criterion (a criterion, not a description — it can fail) |
|---|---|---|
| `passCharacter` | string literal table of `global-metadata.dat` (**UTF-8**, not UTF-16) | length 150–3000, all characters unique, only letters/digits/kana → exactly 1 hit in practice |
| `GUID` | within 512 bytes after `EncrypterKeyData` in `resources.assets` | exactly one 32-char lowercase hex string; more or fewer is an error, not a first-match |
| `Substring` address | disassembly of `GameAssembly.dll` | among targets called repeatedly via `mov $imm,%edx` + `call`, the one with **≥100 calls and a call-site span <64 KB** → unique in the whole binary |
| per-bundle password length | `call Array::new` between those call sites | the immediate is the length; yields `22,23,17,31,20,26,21,26` |
| salt | the ciphertext **filename** | entries matching `/^-?\d+$/` |

If `resources.assets` is absent, the tool streams it out of `data.unity3d` (UnityFS), **decompressing only the
blocks that cover the target** — a 5.19 GB archive costs one header read plus a few reads, about 1 second.

---

## Pairing: no brute force

Earlier versions tried every password on every ciphertext, using "the decrypted header must be `UnityFS`" as the criterion. That works, but it is the opposite of what this tool is for — it should know which password opens which bundle, the way the game itself does.

Now it can. `EncrypterKeyData` in `resources.assets` holds:

```
"EncrypterKeyData"  GUID(32)  [4-byte pad] [int32 N] label x N
                              [int32 N]    (assetPath, int64 hash) x N
```

The two arrays are in the **same order**, so label *i* pairs with hash *i*. `findLabels()` reads that table, `hash -> password` becomes a lookup, and every decryption is by table rather than by trial.

Only when the table does not line up (label count ≠ password count, or the table-derived password fails the `UnityFS` check) does it fall back to trying each password — and that line is marked `试错匹配` (trial match). **The fallback exists, but it is never silent.**

### 2026-11-09: the fallback is gone

Trying passwords is no longer allowed. The order is exact, not statistical: label and password come from the
same `packages[i]` object and are written in a single `writer.Write`, so after compilation they are two
**adjacent `Add` calls** in `PasswordMap`'s static constructor. A trial match could only disguise
"the order was wrong" as "it worked", which is exactly what should surface.

So pairing is one table lookup, and the three failures each get a name, each count as a failure, and
**none of them stops the remaining bundles**:

| Case | Output | Meaning |
|---|---|---|
| in the table, opens | `✓ <hash> [label] → n bytes` | normal |
| not in the table | `✗ <hash>: not in the table` | no label hashes to this filename |
| in the table, does not open | `✗ <hash>: password does not open it (paired with label \`x\`…)` | the order or the password is wrong |
| password count ≠ label count | `[3/5] N password(s) ≠ M label(s) — refusing to guess the order` | the table itself is broken |

Any failure sets the exit code to 1, and every failing name is printed — nothing is silent, nothing

### `--allow-brute`: for investigation only

Trial decryption is off by default. `--allow-brute` brings brute force back, and every hit is annotated,
still counted as a failure, and still exits 1:

```
⚠ -1190579293: paired label `sceneresourcesevent` does not open it, but another password does — the order is suspect
? 1712697374: not in the table, but a brute-force attempt opened it — the table is incomplete
```

`⚠` means "the pairing is wrong", `?` means "a row is missing". Both are **clues, not proof** —
whatever brute force recovered never shows up as `✓`.
garbage is written.

The last case deserves its own note: **when the whole table is broken it stops, rather than reporting
"no password" for each file.** Those two sentences are far apart — the first says "my table is broken",
the second says "these files have no password". Mixing them sends you in the wrong direction.
(Measured 2026-11-09: a broken table used to emit five `noEntry` lines, disguising one root cause as five.)

## AREK.txt interop

```
--arek-out <path>   write `label password hash` after decrypting (same format as the old mod)
--arek-in  <path>   read passwords from it and skip the 41 MB disassembly step
```

The file contains **plaintext passwords** and is written with mode 600. Labels are now genuine, so the old mod and the editor plugin can consume it directly.

## How it works

Encryption lives in `SeekableAesStream` — a **random-access AES-CTR**:

```
key       = PBKDF2-SHA1(password.Trim(), salt = UTF8(hash), 1000 rounds, 32 bytes)
keystream = AES-256-ECB( LE64(blockNumber) ‖ 0^8 ), blockNumber starts at 1
plain[i]  = cipher[i] XOR keystream[i % 16]
```

The `salt` is the **filename** (that decimal integer), so the salt never needs to be searched for.

Passwords are generated by the asset's own editor at build time, and generation/runtime are inverse operations:

| Side | Code | Formula |
|---|---|---|
| build | `EncrypterEditor.cs` | `index = pool.IndexOf(pw[k]) + GUID[k]`, emitted as `Substring(index)` |
| runtime | `EncrypterCore.cs` | `pw[k] = pool[(pool.IndexOf(temp[k]) − GUID[k]) mod 195]` |

Because `Substring(i)` returns **exactly one** character, `pool.IndexOf(temp[k])` is precisely `i mod 195`.
So the immediates of the `Substring(i)` calls, the character pool, and the GUID are jointly sufficient —
**nothing has to be guessed, and the game never has to run.**

---

## Old vs. new packages (from a historical AREK)

This repository has a commit from 2024-12-01, `4daf548 "Delete encrypt keys"`, which removed an
`AidealRays.txt` — the AREK of that build. It listed **5** packages; the current `EncrypterKeyData`
lists **8**. Putting three sources side by side (old AREK, current KeyData, metadata literals) shows
how each package moved between versions:

```
label                       metadata  KeyData  old AREK
common                         yes      yes       -
commonr18                      yes      yes       -
sceneresourcesbattle           yes      yes      yes
sceneresourcesevent            yes      yes      yes
sceneresourcesevent2            -        -       yes    <- old AREK only
sceneresourcesextra            yes      yes       -
sceneresourcesextradefeat      yes      yes       -
sceneresourcestitle            yes      yes      yes
sceneresourcestop              yes      yes      yes
sceneresourcestopextra         yes       -        -     <- code only
```

### Shared

**The hashes are stable.** All four packages present in both versions keep the same hash:

```
sceneresourcesevent     -1190579293
sceneresourcesbattle     -330351619
sceneresourcestitle       66086011
sceneresourcestop       1712697374
```

The hash *is* the salt (`GetSalt(label)` returns it as a string), so salt derivation is stable
across versions.

### Different

**1. Passwords are not version-stable.** Decrypting a current ciphertext with an old AREK password
produces garbage:

```
sceneresourcesbattle   "!suR|..."    not UnityFS
sceneresourcestitle    ",,x«}0A..."  not UnityFS
sceneresourcestop      "j3V3EAAWUl"  not UnityFS
```

So passwords read via `--arek-in` are valid **only for the build they came from**.

**2. Coverage grew.** The 2024-12 build encrypted 5 packages; the current one encrypts 8 —
`common`, `commonr18`, `sceneresourcesextra` and `sceneresourcesextradefeat` were added later.

**3. One package left the base install.** `sceneresourcesevent` had a password in the old AREK,
so it shipped with the game back then. It still has a KeyData entry and `level2` still references
it, but there is no file in `StreamingAssets`. Per the Encrypter manual's DLC section ("asset bundles
that are to be made into DLC are also output to StreamingAssets, so the target asset bundle must not
be included in the game before or after the build"), such packages are **excluded on purpose**,
not forgotten by the packer.

**4. One label exists only in code.** `sceneresourcestopextra` appears in the metadata literals but
in neither KeyData nor the old AREK, and has no file. It is either a leftover reference or part of a
disabled feature — **there is no evidence either way yet**.

### What this means for the tool

- Passwords from `--arek-in` are version-specific; when decryption fails, suspect a stale AREK
  before suspecting the derivation.
- "How many decrypted" must not be a hard-coded number. Compare the **KeyData declaration count**
  against the **actual file count** in `StreamingAssets`; the difference is what is genuinely missing.

## Known labels, salts and passwords

**The salt is the ciphertext filename** — `GetSalt(label)` returns the hash as a string, and this holds
in every version tested. The table below is measured, and every row passed the same check: the first
four decrypted bytes are `UnityFS`.

| Version (build date) | metadata | implementation | passwords | note |
|---|---|---|---|---|
| Cien bonus 2212+ (2022-12-28) | v24 | `Encrypter.Demo` | 1 | ships only `sceneresourcesevent` |
| Cien bonus 2301 (2023-01-31) | v24 | `Encrypter.Demo` | 1 | KeyData not at the usual place, see below |
| Cien bonus 2302 (2023-02-25) | v24 | `Encrypter.Demo` | 1 | |
| Base game 1.0 (2023-09-16) | v24 | `Encrypter.Demo` | 5 | |
| いちゃらぶ Extra v1.1.3 (2025-01-10) | v24 | `Encrypter.Demo` | 6 | declares 6, ships 1 (the rest are excluded at build time as DLC) |
| Base game 2.2.2 (2026-07-01) | v31 | full | 8 | `passCharacter` + `Substring`, not plaintext |

### The salt is `label.GetHashCode()`

The generator is one line in the plugin source:

```csharp
// Editor/Main/EncrypterEditor.cs
int hash = packages[p].packageList[i].label.GetHashCode();
reference.hash = hash;
```

`GetSalt(label)` then stringifies that hash and pads it with `'0'` to at least 8 characters:

```csharp
salt = KeyData.reference[labelName].hash.ToString();
while (salt.Length < 8) salt += "0";
```

So **the salt is a function of the label, and has nothing to do with the password.** What is reproduced
here is .NET Framework / Mono's `String.GetHashCode()` — `h1 = h2 = 5381`, odd characters
`h1 = h1*33 ^ c`, even ones likewise, finally `h1 + h2*1566083941`. Unity runs on Mono, so it is
**deterministic** (process-wide random seeds only arrived with .NET Core).

Six known pairs all match:

```
sceneresourcesevent    -1190579293      sceneresourcestop       1712697374
sceneresourcesbattle    -330351619      sceneresourcesevent2    1999908157
sceneresourcestitle       66086011      sceneresourcesextra     1208925433
```

**What this buys: KeyData is no longer required.** The filename follows from the label, so a label tells
you which file to pair with; and in reverse, computing hashes and matching them against real filenames
recovers the labels themselves — the check is **self-verifying**, since a random string hitting one
specific filename is on the order of 2⁻³². The Cien bonus 2301 ships no KeyData at all; this is how its
single label went from "trial and error" to "computed".

**Its boundary matters.** The algorithm is pinned to Mono's implementation. If the runtime ever changes,
results shift as a whole **without any error**. So the tool validates the model against known
label→hash pairs first (`[2.5] salt model: ... matches all N records`) and exits if it disagrees —
carrying on with computed salts would turn "cannot decrypt" into "decrypted the wrong thing".

### Salt is version-stable, passwords are not

The same label has the same hash in every version. But the password differs per build — the strongest
evidence is `sceneresourcesevent`: the salt is `-1190579293` in four versions, while its password is four
different strings. Use any one of them on another version and the first four bytes are not `UnityFS`.

Passwords are pure randomness:

```csharp
packages[i].password = GeneratePassword(12 + Random.Range(4, 20));   // 12–31 chars from a 195-char set
```

No seed, no derivable relation to the label.

### Known gaps

- **Cien bonus 2301 has no KeyData.** Its `resources.assets` and `sharedassets0.assets` contain none;
  the hit inside `globalgamemanagers.assets` is the **class name in the type-name table** (next to
  `IKA9nt.Encrypter.dll`). Fixed 2026-11-09: the check is now "can a full label/hash table be parsed",
  not "does the string appear", and the missing-label case is handled by `label.GetHashCode()`.
- **No samples for 2.1 / 2.1.x / 2.2 / 2.2.1**, so the switchover cannot be pinned down further than
  "between 1.9.x (v24/Demo) and 2.2.2 (v31/full)".
- **Of the 6 password candidates in Extra v1.1.3 only 1 has a shipped file**; whether the other 5 belong
  to the DLC-excluded packages, there is no evidence either way.

### Three terminal states

Every ciphertext lands in exactly one of three, and the marker tells you what to fix:

| Marker | Meaning | What to do |
|---|---|---|
| `✓` | paired, decrypted | — |
| `?` | not paired, recovered by brute force (`--allow-brute`) | a row is missing, or the table was never built |
| `!` | present on disk, but brute force cannot open it either | nothing in the table opens it |

`!` is not `✗`: `✗` is a **verdict** (the table is broken, the password is wrong), while `!` means
**not enough information** — the file is really there, no known password opens it.

## verify: is the output actually correct?

```
node ika9nt-unlock.mjs verify --dir <decrypted dir>
```

It reads a UnityFS file **for real**: header, blocksInfo (LZ4-decompressed), member table.

**Why not just check that the header says UnityFS**: those 8 bytes are the least likely part to be
wrong. Measured — zero out 3000 bytes starting at offset 200 of a good file: the size is unchanged and
the header is intact, so a header check sees nothing. Decompressing blocksInfo reports
`lz4 33651 != 36799` immediately.

The criterion is "all parseable": **one failure fails the run, exit code 1**. An empty directory counts
as not-measured (exit 2), not as passing.

```

```
node ika9nt-unlock.mjs verify --self-test    # a criterion for the criterion
```

It builds a few bad files and checks, one by one, that `verify` reacts: empty file, magic only,
wrong magic, good header with zeros after it. **Any mismatch fails the self-test.**

**Mutation-tested**: making `inspectUnityFS` always return success turns 6 of the 7 rows red.

**It only covers half**: it proves bad files are rejected, not that good files are accepted — that
needs a real UnityFS fixture, and no sample is in this repo. That direction is covered by running
`verify` over real decrypted output.

## Limits

Stated plainly:

- **Handles IKA9nt.Encrypter only.** A different encryption scheme invalidates all of them; the tool
  errors out rather than silently producing garbage.
- **Requires `objdump`.** `unlock` disassembles a 41 MB `GameAssembly.dll` (about 6 seconds). `scan` does not.
- **Assumes `EncrypterKeyData` exists.** If the game never shipped a key resource, `findGuid` fails loudly.
- **Does not parse UnityFS internals.** The output is standard `UnityFS`; use something else (AssetStudio,
  UABEA, …) to read the SerializedFile / Texture2D inside.
- **Does not handle the no-encrypt marker.** The asset supports tagging bundles with
  `@ThisAssetBundleisNoEncrypt`; those are unencrypted and simply won't match — they land in "skipped".
- **Not validated on a second game.** The criteria were derived from one sample (IL2CPP v31 / Unity
  2022.3.62f2). They should still hold for other games because they are structural rather than hard-coded
  addresses, but **I have no evidence for that.**

---

## Languages

Progress output follows the runtime locale: `--lang` > `IKA9NT_LANG` > system `LC_ALL`/`LC_MESSAGES`/`LANG` > English.

```bash
node ika9nt-unlock.mjs unlock --game ./GameDir --lang ja
IKA9NT_LANG=zh node ika9nt-unlock.mjs scan --game ./GameDir
LANG=ja_JP.UTF-8 node ika9nt-unlock.mjs unlock --game ./GameDir
```

`zh` / `en` / `ja` are supported. **Only human-facing progress text is translated** — JSON, field
names, paths and error codes stay as-is, so scripts that parse the output are unaffected.

With no explicit locale the tool uses English rather than guessing.

## Layout

```
ika9nt-unlock.mjs      the tool (no third-party dependencies)
legacy/                the previous version of this project, kept for reference only
  Editor/              Unity editor scripts used by the runtime decryptor
  MelonMod/            the MelonLoader injector-based decryptor
  README.previous.md   its README (documents the AREK.txt format)
  LICENSE.previous     its license
```

`legacy/` is **unmaintained**. It is kept because it is the original source for how `SeekableAesStream`
is implemented.

---

## License

See [`LICENSE`](LICENSE). The license for the previous project (inside `legacy/`) is at
[`legacy/LICENSE.previous`](legacy/LICENSE.previous).
