# VTER ATO87 HE: WebHID protocol spec (reverse-engineered)

Source: the official driver `vter.driveall.cn`, from the bundles `app.94fa93896fc63cff684f.js`,
`vendor.9e38d5137bb1fffd5a1a.js` and `manifest.3ad1d5771e9b13dbdad2.js`. Prettified copies are in
`analysis/*.pretty.js`. Line numbers below point into `analysis/app.94fa93896fc63cff684f.pretty.js`.

Labels used below:
- **[C] Confirmed from code**: read directly from the vendor JS.
- **[G] Guessed**: inferred from names, UI strings or patterns. Check it against the real board
  (dry-run compare) before relying on it.
- **[HW] Seen on hardware**: observed on the real board (PID 0x8051). This beats [C] and [G].

The site is built with Vue 2, Vuex and Element-UI, bundled by webpack 3. All HID logic sits in one
object that the minifier named `Ra` (line ~65028). The Vuex module `device` (line ~62862) caches the raw
tables the board sends back.

---

## 1. Device discovery

| Field | Value | Status |
|---|---|---|
| vendorId | `0x0C45` (3141). This is Sonix/Microdia, the MCU vendor, not VTER | [C] line 58282 |
| productId (standard switch build) | `0x8030` (32816) | [C] |
| productId ("axial" / multi-switch build) | `0x8051` (32849) | [C] |
| Other VTER PIDs in the filter | `0x8052` (32850), `0x8031` (32817) | [C], other VTER models |
| usagePage | `0xFF68` (65384), vendor-defined | [C] |
| usage | `0x61` (97) | [C] |
| Model match | `device.productName === "Ato87"` **and** productId | [C] line 74218 / 54938 |

The filter list (`T("vter")`, line 58281):

```js
{ vendorId: 0x0C45, productId: 0x8030, usagePage: 0xFF68, usage: 0x61 }
{ vendorId: 0x0C45, productId: 0x8051, usagePage: 0xFF68, usage: 0x61 }
{ vendorId: 0x0C45, productId: 0x8052, usagePage: 0xFF68, usage: 0x61 }
{ vendorId: 0x0C45, productId: 0x8031, usagePage: 0xFF68, usage: 0x61 }
```

> **Your board, confirmed on hardware 2026-11-27 (Windows HID caps):** PID **`0x8051`**, which has
> the switch-type selector (aurora/jade/king; see §6). Interfaces:
>
> | Interface | Usage page / usage | In / out / feature report bytes |
> |---|---|---|
> | MI_00 | boot keyboard | (locked by Windows) |
> | MI_01 | keyboard, mouse, consumer `0x000C/0x01`, system `0x0001/0x80` | — |
> | **MI_02** | **`0xFF68` / `0x61`, config** | **65 / 65 / 0** (64 + report ID) ✔ matches §2 |
> | MI_03 | `0xFF67` / `0x61` | 0 / **4097** / 65. See DO NOT SEND |

Two ATO87 profiles exist in the device table (line 54938):

| PID | isAxial | trip (max travel) | default actuation | RT sensitivity default / min / max |
|---|---|---|---|---|
| 0x8030 | no | 34 → 3.4 mm | 12 → 1.2 mm | 16 / 8 / 240 (0.16 / 0.08 / 2.40 mm) |
| 0x8051 | yes | 33 → 3.3 mm | 12 → 1.2 mm | 10 / 2 / 240 (or 10×trip when axial) |

Switch types for 0x8051: `aurora = 1`, `jade = 2`, `king = 3` (default 1). [C]

## 2. Transport

| Item | Value | Status |
|---|---|---|
| Report ID | `0` (unnumbered reports): `device.sendReport(0, data)` | [C] line 65222 |
| Report length | **64 bytes** when usagePage = `0xFF68`, otherwise 32 | [C] `getPackLen`, line 65081 |
| Direction | Output reports to the board; replies arrive as `inputreport` events | [C] |
| Feature reports | **Not used** (no `sendFeatureReport` / `receiveFeatureReport` anywhere) | [C] |
| Checksum | **None** | [C] (no builder computes one) |

The vendor code sometimes sends 8-byte buffers (`buildPkt_Init`). My implementation should always
send the full 64 bytes, zero-padded. **[G]** Chrome may pad short buffers, but sending the full
length is the safe choice.

## 3. Packet format

Every packet (in both directions) has the same 8-byte header, followed by up to 56 payload bytes.
**Except byte 0:** requests start with `0xAA`, but **replies start with `0x55`** (see the HW label below).

```
offset  0     1     2      3        4        5..7    8 .. 63
       +-----+-----+------+--------+--------+-------+------------------+
       | AA  | CMD | LEN  | OFF_lo | OFF_hi | 00 00 | payload (≤ 56 B) |
       +-----+-----+------+--------+--------+-------+------------------+
```

| Byte | Meaning | Status |
|---|---|---|
| 0 | Magic: `0xAA` in requests [C]; **`0x55` in replies [HW]**. The vendor code never checks reply byte 0, so this was only found on hardware | [C] / [HW] |
| 1 | Command ID | [C] |
| 2 | Payload length for this chunk (max 56 = `0x38`) | [C] |
| 3–4 | **Byte offset** into the target table, uint16 little-endian | [C] |
| 5–7 | Always 0 | [C] |
| 8–63 | Payload | [C] |

Simple commands (`sendReportCmd`, line 65229) use a different layout: `AA CMD p0 p1 p2 p3 00 …`,
with the parameters at bytes 2..5 and no offset field.

### 3.1 Big tables are transferred in 56-byte chunks, stop-and-wait (`sendReportSuper`, line 65235)

1. Split the table into 56-byte chunks.
2. Send chunk 0 with `OFF = 0`.
3. Wait for an input report whose `byte[1] == CMD` (the board echoes the command), then send the next
   chunk with `OFF += 56`.
4. Stop after the last chunk.

**Quirk [C]:** the LEN byte is 56 on every chunk except the last, which carries the remainder. The
exception is a table with only one chunk: it always says `LEN = 0x38` even when the data is shorter
(for example the 16-byte settings write below). Copy this quirk exactly, because the firmware is
used to it.

**Reads use the same mechanism.** The site "writes" a buffer with a read command ID (`0x10`–`0x18`).
The board ignores the payload and replies with `AA CMD LEN OFF_lo OFF_hi … data[LEN]`. The client
copies `reply[8 .. 8+LEN)` into `table[OFF ..]` (function `Hi`, line 62858). [C]

**Timeout [C]:** if no reply comes for 5 s, the site resends the same packet, up to 3 times, and then
treats the board as disconnected.

**Write replies [HW] (first real write, 2026-11-27, PID 0x8051):** the board answers each write
chunk by echoing the **entire packet** (offset, LEN and data) with byte 0 changed to `0x55`, e.g.
`TX AA 27 38 88 01 … 02 00 32 00 0A 00 0A 00` → `RX 55 27 38 88 01 … 02 00 32 00 0A 00 0A 00`.
Writes take about **18 ms per chunk** (reads about 4 ms), which fits a flash write. A 19-chunk RT
write plus the end marker finishes in about 0.4 s. Read-back after a no-op write was byte-identical.

**End marker [G], reply [HW]:** the board replies `55 00 38 00 …` (all zeros) to it.

**Persistence [HW] (2026-11-27):** a real one-key write (Pause, key 102: `C8 00` → `BE 00`, 2.00 →
1.90 mm), sent as the full table plus the `0x00` marker, **survived unplugging the keyboard**. Writes
are therefore stored in non-volatile memory. Still unknown: whether `0x00` triggers the save or
each chunk is saved as it arrives. The driver always sends `0x00`, like the vendor, and this will not
be tested by leaving it out. after every write batch, and at the end of the initial read, the site sends
command `0x00` with 4 zero bytes (`getWaitSendOver(0, [0,0,0,0])`). It may mean "commit / save to
flash" or it may be a no-op. **My driver should send it the same way to match the vendor.**

## 4. Command table

Read commands have bit `0x10` set; write commands have bit `0x20` set (write = read + 0x10). [C]

| Read | Write | Table | Size (bytes) | Chunks | Status |
|---|---|---|---|---|---|
| `0x10` | — | Device info | 24 | 1 | [C] |
| `0x11` | `0x21` | Keyboard settings (rate, dead zones, sleep…) | 32 (write 16) | 1 | [C] |
| `0x12` | `0x22` | Keymap, base layer (4 B per key) | 512 | 10 | [C] |
| `0x13` | `0x23` | Lighting effect | 16 | 1 | [C] |
| `0x14` | `0x24` | Per-key RGB (4 B per key) | 512 (writes 504) | 10 | [C] |
| `0x15` | `0x25` | Macros | 4008 | 72 | [C] |
| `0x16` | `0x26` | Keymap, Fn layer (4 B per key) | 512 | 10 | [C] |
| `0x17` | `0x27` | **Rapid trigger / actuation (8 B per key)** | 1024 | 19 | [C] |
| `0x18` | `0x28` | DKS (dynamic keystroke), 16 B per slot | 1024 | 19 | [C] |
| `0x32` | `0x42` | "Music" (probably audio-reactive lighting) | ? | ? | [C] IDs only; unused for this model |

Simple commands (`sendReportCmd`):

| Packet | Meaning | Status |
|---|---|---|
| `AA 0F FF 00 00 00 …` | **Factory reset**: resets *all* keyboard settings | [C] line 70877 (`handelResetting`, confirm dialog "This will reset all keyboard settings") |
| `AA 0F 05 00 00 00 …` | **Clear calibration** (button "Clear Calibration") | [C] line 70319 / 73724 |
| `AA 64 00 00 00 00 …` | Enter travel-calibration mode | [C] line 72175 |
| `AA 65 00 00 00 00 …` | **Save calibration** and leave calibration mode | [C] line 72179 |
| `AA 66 …` / `AA 67 …` | A hidden "Selectable Axles" switch, on/off; not shown for VTER | [C] ID / [G] meaning |
| `AA 62 …` (8 B) | `buildPkt_Status`, defined but never called | [C] / unknown |
| `AA 00 …` | End-of-batch marker (see §3.1) | [C] sent / [G] meaning |

Board-initiated input reports, handled in `getStoreData` (line 65266):

| byte[1] | Meaning | Status |
|---|---|---|
| `0x10`–`0x18` (bit 0x10 set) | Read reply: copy into the cached table | [C] |
| `0xFB` (251) | Calibration / live travel. In calibration mode `[2]`=key, `[3]`=state; otherwise `[10..11]` = current depth and `[12..13]` = full depth (u16 LE), shown as a % | [C] structure / [G] field names |
| `0xFC` (252) with `[2]==4` | Board is disconnecting (for example a mode switch) | [C] |

## 5. Handshake and initial read

There is **no authentication or special handshake**. After `device.open()` the site
(`getDeviceInfo`, line 74334) does this:

1. `addEventListener("inputreport", …)`
2. Read `0x10` device info (24 B)
3. Read `0x11` settings (32 B)
4. Read `0x12` keymap (512 B)
5. Read `0x13` lighting (16 B)
6. Read `0x14` per-key RGB (512 B)
7. Read `0x15` macros (4008 B)
8. Read `0x16` Fn layer (512 B)
9. Read `0x17` RT table (1024 B)
10. Read `0x18` DKS (1024 B)
11. Send `0x00` end marker

Each step waits until the previous transfer has finished (`Ra.SendState`). For my driver, steps
2, 3 and 9 are enough for Phase 2.

Example first packet, the device-info read (64 bytes) [C]:

```
AA 10 38 00 00 00 00 00  00 00 00 00 00 00 00 00
00 00 00 00 00 00 00 00  00 00 00 00 00 00 00 00
00 00 00 00 00 00 00 00  00 00 00 00 00 00 00 00
00 00 00 00 00 00 00 00  00 00 00 00 00 00 00 00
```

Note that LEN = `0x38`, not `0x18`, because of the single-chunk quirk.

**Real reply from the board [HW] (PID 0x8051, 2026-11-27)**, about 8 ms after the request:

```
55 10 38 00 00 00 00 00  00 00 00 92 45 0C 51 80  02 01 00 00 66 01 04 10  0F 10 00 … (zeros)
```

- Byte 0 is `0x55` (the reply magic).
- The LEN echo is `0x38` even though the table is 24 bytes: the board echoes the requested LEN.
- The offset echo is `00 00`.
- Table bytes 4–5 = `45 0C` and 6–7 = `51 80` are the board's own **VID `0x0C45` and PID `0x8051`**, little-endian.
  (An earlier note said 3–4/5–6. That came from misreading a screenshot by one byte; the exact copied log is authoritative.)

RT table read, 19 packets (only the headers shown; the rest is zeros) [C]:

```
AA 17 38 00 00 …   chunk 0   offset    0
AA 17 38 38 00 …   chunk 1   offset   56
AA 17 38 70 00 …   chunk 2   offset  112
…
AA 17 10 F0 03 …   chunk 18  offset 1008, len 16
```

### 5.1 Device info table (`0x10`, 24 B), offsets into the *table*

[HW] On PID 0x8051 the table reads
`00 00 00 92 45 0C 51 80 02 01 00 00 66 01 04 10 0F 10 00 …`. Offsets 4–7 hold VID/PID (above).
With these bytes the vendor formulas below **hold**: firmware = (`0x02` + 100×`0x01`)/100 =
**1.02**, and macro capacity = `0x00 + ((0x92 & 0x7F) << 8)` = **4608 bytes** (bit 7 of offset 3 is
masked off; meaning unknown). Offset 17 is `0x10`; it is labelled battery, but on a wired board it
is meaningless. Offsets 20–21 (switch model) are `0`.

| Off | Meaning | Status |
|---|---|---|
| 2–3 | Max macro size = `b2 + ((b3 & 0x7F) << 8)` | [C] |
| 8 | Firmware version low byte, BCD-like: `(b8 & 0x0F) + 10*(b8 >> 4)` | [C] |
| 9 | Firmware version high: `version = (lo + 100*b9) / 100`, for example "1.05" | [C] |
| 17 | Battery % (wireless models only; 32-byte transport polls it every 5 s) | [C] / [G] for ATO87 (wired) |
| 20–21 | Switch ("axial") model ID, u16 LE, looked up in `config.driveall.cn/axial.json` | [C] |

## 6. Rapid trigger / actuation table (`0x17` read / `0x27` write)

**8 bytes per key**, at `offset = keyIndex * 8`. 126 slots are used (126 × 8 = 1008; the table is
1024). [C] lines 70399–70418 and 72212.

| Byte | Field | Encoding | Status |
|---|---|---|---|
| 0 | Switch type | `0` on PID 0x8030. On 0x8051: 1 aurora / 2 jade / 3 king (0 means use the default, 1) | [C] |
| 1 | Flags | bitmask, see below | [C] |
| 2–3 | **Actuation point** | u16 LE, **0.01 mm** | [C] |
| 4–5 | **RT press sensitivity** ("downstroke") | u16 LE, **0.01 mm** | [C] |
| 6–7 | **RT release sensitivity** ("upstroke") | u16 LE, **0.01 mm** | [C] |

How the units were derived:
- Read side (line 61047): `action_point_mm = raw / 100`. The UI slider stores `triggerVal` in 0.1 mm
  and the writer does `raw = 10 * triggerVal`. So **1.20 mm → 120 → bytes `78 00`**. [C]
- Sensitivity is shown as `value / 100` mm (`getSensitivityValue`, line 64314), and it warns when the
  value is ≤ 0.04 mm. So **0.30 mm → 30 → `1E 00`**. [C]
- **RT on/off has no separate flag.** Turning "Rapid Trigger" off sets press and release to `0`
  (`handleSeparate`, line 64445). Non-zero values mean RT is on. [C]
- If actuation is 0, the UI falls back to the model default (`currentTrip`, 1.2 mm). [C]
  Writing 0 is probably not useful.
- Actuation is clamped to `trip` (3.4 / 3.3 mm). For axial models, sensitivity is clamped to at least
  `minSensitivity`. [C]
- "Separate press/release" (`separate_style`) is UI-only. When it is off, both values are equal. [C]

Flags byte (byte 1):

| Bit | UI name | Meaning | Status |
|---|---|---|---|
| 0 (`0x01`) | "Full Distance Fast Trigger" (`whole`) | RT active over the whole travel, not only after the actuation point | [C] |
| 1 (`0x02`) | `isBottom` | No UI for this model; meaning unknown | [C] bit / [G] meaning |
| 2 (`0x04`) | "Rage mode" (`rt_mode`) | Max-precision RT; only shown when the model has `isModel`, which ATO87 does not | [C] bit |

**[HW] Real RT table (PID 0x8051, 2026-11-27):** used keys read `02 00 C8 00 00 00 00 00` (switch
type 2 = jade, actuation 2.00 mm, RT off). W/A/S/D (34, 49, 50, 51) read `02 00 32 00 0A 00 0A 00`
(0.50 mm, RT 0.10/0.10, flags 0), and empty slots are all zeros. This confirms the 0.01 mm unit, the
u16 LE encoding, "RT on = non-zero sensitivity", and the key indexes.

**Vendor bug [C]:** `getSenRt` recodes the UI action value 1..7 with an if-chain, so some combinations
drop bits (3 → `0x02`, 6 → `0x02`, 7 → `0x00`). My encoder will write the bitmask directly.

**The site always rewrites the whole 1024-byte table** after any change (19 packets, then `0x00`).
[C] Partial writes (one chunk at its offset) probably work, since the firmware honours OFF/LEN,
but that is **[G]**. Phase 2 will default to full-table writes, read-modify-write.

### Example: key **A** (index 49) → 1.20 mm actuation, RT 0.30 / 0.30, full-travel RT off

Record offset = 49 × 8 = 392 = `0x188`. 392 / 56 = 7, so it is the first record in chunk 7:

```
AA 27 38 88 01 00 00 00   00 00 78 00 1E 00 1E 00   <- header + key 49 record
                          [type][flg][ act ][ prs ][ rel ]
… followed by key 50 (S) … key 55 (J) records, unchanged from the read-back
```

### Example: RT disabled on that key, actuation 2.00 mm

```
… 00 00 C8 00 00 00 00 00 …
```

## 7. Keyboard settings (`0x11` read 32 B / `0x21` write 16 B)

Table offsets (reply byte = table offset + 8). [C] lines 70071 and 70312:

| Off | Field | Values | Status |
|---|---|---|---|
| 3 | Sleep timer (`restTime`) | number; units unknown (minutes?) | [C] field / [G] units |
| 5 | **Polling rate** | `3` = 1 kHz, `5` = 4 kHz, `6` = 8 kHz | [C] (`reportRateList`, line 63408) |
| 8 | **Top dead zone** | 0–50 (UI default 30 when enabled) | [C] range / [G] units, probably 0.01 mm → 0–0.50 mm |
| 9 | **Bottom dead zone** | 0–50 | same as above |
| 11 | Stability mode | 0/1 | [C] |
| 14 | Adaptive dynamic calibration (beta) | 0/1 | [C] |
| 15 | Single-key wakeup | 0/1 | [C] |

Rate codes other than 3/5/6 are **unknown**; the site never offers them. I no longer guess
"0/1/2/4 = 125/250/500/2000 Hz": the unrelated AE64 firmware uses the *opposite* order
(0 = 8K … 5 = 250, see `analysis/COMPARISON.md`), so there is no "natural" ordering to assume.
**Never send codes other than 3, 5 or 6.**

**Rate change probably re-enumerates USB [G]:** the AE64 driver expects its board to disconnect and
come back after a polling-rate write, then reconnects and verifies. A Phase 3 polling write here
must handle a disconnect the same way: reconnect, re-read `0x11`, compare.

**[HW] On PID 0x8051 (firmware 1.02) the `0x11` read returns 56 zero bytes**, even though the board
runs at 8 kHz. So polling code 0 is shown as "unknown". Either this firmware doesn't report settings
here, or 0 means "default". **Do not write `0x21` on this board** until this is understood: a
read-modify-write would write zeros.

**Write is all-or-nothing [C]:** `handleClickReport` builds a fresh 16-byte array and fills only the
fields above. Everything else is 0. Always do read → modify → write.

Example: 8 kHz, dead zones 0, stability off, auto-cal off, wakeup off, sleep 0:

```
AA 21 38 00 00 00 00 00   00 00 00 00 00 06 00 00 00 00 00 00 00 00 00 00   (+ zero pad to 64)
```

## 8. Keymap (`0x12`/`0x22` base, `0x16`/`0x26` Fn layer), Phase 3

4 bytes per key at `keyIndex * 4`. [C] lines 74556–74640 and 70906:

| byte0 type | Meaning | byte1 | byte2 | byte3 |
|---|---|---|---|---|
| 0 | Default / unmapped | — | — | — |
| 1 | Mouse | button mask | value | — |
| 2 | Keyboard | modifier mask (when "special") | HID usage | — |
| 3 | Consumer / media | usage lo | usage hi | — |
| 6 | Macro | macro index | — | — |
| 8 | DKS | DKS slot (offset/16) | — | — |
| 9 | Mod-tap | key 1 | key 2 | hold time |
| 10 | Toggle | key | — | — |
| 11 | SOCD | mode | key 1 | key 2 |
| 12 | "RS" (rapid snap) | — | key 1 | key 2 |

The byte meanings for types 9–12 come from the read-side parser and are **[G]** until they are
checked against writes.

**Type 2 byte 1 is the standard HID modifier byte [C]** (the vendor key list gives L-Ctrl = 1,
L-Shift = 2, L-Alt = 4, L-Win = 8, R-Ctrl = 16, R-Shift = 32, R-Alt = 64; R-Win = 128 by the HID
standard). A modifier key is stored as `[2, bit, 0, 0]` (e.g. L-Ctrl = `02 01 00 00`), and a normal key
as `[2, 0, usage, 0]` (e.g. A = `02 00 04 00`). Byte 2 uses the USB HID keyboard-page usages. Type 3
holds a consumer-page usage (u16 LE), e.g. Vol+ = `03 E9 00 00`. The driver's name table is our own,
written from the public HID Usage Tables (`src/keymap.ts`).

Reads `0x12` (base) and `0x16` (Fn) are 512 B = 10 chunks (last chunk LEN 8 at offset `0x1F8`). They
are on the allow-list since Phase 3 increment 1. **Writes `0x22` (base) / `0x26` (Fn)** were added in
increment 2: the full 512-byte table, 10 chunks + `0x00`, same transfer as RT.

**[HW] Keymap writes on the user's ATO87 (PID 0x8051, fw 1.02), 2026-11-27:**
- `0x22` (base layer) works. Each chunk is echoed as `55 22 …` with its offset, the end marker is
  answered, and the read-back is identical. A no-op write and a real one both worked.
- **Base remap takes effect immediately** (no replug): ScrLk → Mute (`03 E2 00 00` at offset
  100×4) muted the PC when ScrLk was pressed. This confirms type 3 = consumer usage, u16 LE.
- **The Fn-layer table `0x16`/`0x26` is stored but ignored.** Fn+ScrLk → Mute was written and read
  back correctly (`03 E2 00 00`), but pressing Fn+ScrLk did nothing. This matches the vendor site:
  its Fn-layer editor switch (`handleClcikFn`) is never wired to the UI, and the ATO87 device entry
  has no `fn` key list (Fighting68 does). Fn combos on this board are built into the firmware.
  **`0x26` was therefore removed from the allow-list**; the driver shows the Fn layer view-only.
- After all tests every table (RT, keymap, Fn, lighting, colours) was byte-identical to the
  pre-test backup (sha256 `adf77bb6…`). Driver rules (`validateKeymapWrite`): only the 87 physical keys may change; the Fn key (85)
is never remapped on the base layer; written entries are only type 0 (all zeros), type 2 (usage
`0x04`–`0x73`, byte 3 = 0) or type 3 (known media codes). Assigning a key its own factory function
stores type 0, matching how the firmware stores "no change".

**[HW] On the user's board both keymap tables read back as all zeros.** Type `0` therefore means "no
override stored: the key does its factory function" (base layer), or "no Fn function" (Fn layer).
The firmware stores only changes. Remaps would appear as non-zero entries, e.g. Caps → LCtrl =
`02 01 00 00` at offset 48×4.

## 9. Lighting, Phase 3

`0x13`/`0x23` lighting effect, 16 B [C] (`getSendReportAll`, line 72225):

| Off | Field |
|---|---|
| 0 | Effect ID (0 = off) |
| 1,2,3 | R, G, B |
| 4 | `0xFF` |
| 8 | "colourful" (rainbow) flag 0/1 |
| 9 | Brightness (default 5) |
| 10 | Speed (default 3) |
| 11 | Direction |
| 14,15 | `AA 55` trailer |

`0x14`/`0x24` per-key RGB: 4 B per key = `[keyIndex, R, G, B]` at `keyIndex * 4`. [C] line 72467.
Effect 19 (index) is "user/custom" mode.

**Read layout [C]** (`setColorInfo`, line 63195): the reply mirrors the write: table byte 0 = effect,
1–3 = R/G/B, 8 = rainbow flag, 9 = brightness, 10 = speed, 11 = direction. Brightness and speed
sliders are 1–5 (line ~72940).

**Effect IDs [C]** (vendor effect list, line ~60420). The names are our own short labels.

| ID | Effect | colour / speed / direction |
|---|---|---|
| `0x01` | Static | ✔ / – / – |
| `0x02` / `0x03` | Light on press / dark on press | ✔ / ✔ / – |
| `0x04` / `0x05` | Starry / snowfall | ✔ / ✔ / – |
| `0x06` | Random colours | – / ✔ / – |
| `0x07` | Breathing | ✔ / ✔ / – |
| `0x08` | Spectrum cycle | – / ✔ / – |
| `0x09` | Fountain | ✔ / ✔ / – |
| `0x0A`–`0x0C` | Criss-cross / wave / winding | ✔ / ✔ / ✔ |
| `0x0D`–`0x0F` | Reactive / reactive cross / ripple | ✔ / ✔ / – |
| `0x10` | Flow | ✔ / ✔ / ✔ |
| `0x11` | Layers | ✔ / ✔ / – |
| `0x12` | Diagonal rain | ✔ / ✔ / ✔ |
| `0x13` | Back and forth | ✔ / ✔ / – |
| `0x80` | Custom (per-key colours from `0x14`) | ✔ / – / – |

Reads `0x13` (16 B, one chunk) and `0x14` (512 B, 10 chunks) are allowed since Phase 3 increment 1;
**writes `0x23`/`0x24` are not**.

**[HW] Real lighting read (2026-11-27):** `0B FF FF FF 00 00 00 00 01 05 03 01 00 00 00 00` → effect
`0x0B` (wave), colour white, rainbow on, brightness 5, speed 3, direction 1. Note: on read, byte 4
is `00` and bytes 14–15 are `00 00`. The `FF` and `AA 55` the vendor puts there on **write** are
not echoed by the stored table, which matters for read-modify-write. The per-key colour table `0x14`
read back as all zeros (no custom colours stored).

**[HW] Lighting writes `0x23` (PID 0x8051, fw 1.02, 2026-11-27):** a single chunk (`AA 23 38 00 00 …`,
the 16-byte table) plus `0x00`, echoed like the other writes. Write layout as the vendor does it:
byte 4 = `FF`, bytes 14–15 = `AA 55`, rainbow at byte 8, brightness/speed 1–5, direction 0/1
(the vendor's two arrow buttons). Tests:
- No-op write (wave, white, rainbow): accepted; the read returns `00` at bytes 4/14/15.
- Static red, rainbow off (`01 FF 00 00 FF 00 00 00 00 05 03 01 00 00 AA 55`): **the keyboard turned
  solid red and stayed red after an unplug**, but every later read returned
  `01 FF FF FF … 01 …` = Static, **white, rainbow on**. The red was not in `0x14` either.
- **Conclusion: the `0x13` read reports the effect byte but not the colour (1–3) or rainbow flag (8).**
  Brightness, speed and direction were not changed, so they are still unproven either way. The
  driver verifies lighting writes only on effect/brightness/speed/direction, remembers the colour it
  wrote during the session, and tells the user to check colour on the keyboard.
- **Restoring from the backup was wrong.** It wrote the backup's rainbow flag `1`, and the keyboard
  showed a **rainbow** wave, but the user's real setting was a **white** wave (rainbow off). So the
  stale rainbow flag was already there in the very first read, before any of our writes. Fixed by
  writing wave, white, rainbow `0` (user-confirmed setting). The read still says rainbow `1` afterwards.
- **Consequence:** backups cannot hold colour/rainbow on this board. The driver's backup restore (and
  the runner's `light-revert`) now take only effect/brightness/speed/direction from a backup and keep
  the current colour/rainbow (`lightingFromBackup`).
**[HW] Per-key colours `0x24` (2026-11-27):**
- Write = **126 slots × `[slot index, R, G, B]` = 504 bytes**, exactly 9 chunks of 56 with no short last
  chunk. Byte 0 of every slot is its index, even for slots with no key (vendor `getLedUserInfo` /
  `getUserPack` [C]). The read is padded to 512.
- **This table reads back truthfully** (unlike the colour bytes of `0x13`): after a write, W read
  `22 FF 00 00`. The index bytes are stored too, so after the first write the table is no longer
  all zero.
- **Custom effect:** write `0x80` (as the vendor does). **The board then reports `0x14`** (= 20,
  Custom's position after effects `0x01`–`0x13`). Decoding maps `0x14` back to Custom.
- Test: W/A/S/D red + Custom → **only W/A/S/D lit red** (user-confirmed). Restored afterwards to wave
  with the user's confirmed white / rainbow off, and per-key colours black (read-back verified).
- The driver writes colours **before** switching the effect, so Custom shows finished colours.

**Colour/rainbow handling in the driver:** because `0x13` never reports them, the driver remembers the
colour/rainbow it last wrote per keyboard (browser storage). If it has none, a lighting write is
refused until the user sets colour and rainbow explicitly. A fresh session could otherwise
re-send the stale "rainbow on" and change the user's lighting without asking.

## 10. Profiles

**There is no on-board profile command.** [C] "Profiles" live in the browser's `localStorage`
(`ProfileList`). Switching profiles re-uploads every table (`0x22`, `0x23`, `0x24`, `0x25`, `0x27`,
`0x28`, then `0x00`; line 70783). Import/export is JSON on the client.

## 11. Key index table: ATO87 (`getFighting87`, line 12291) [C]

`index` is the number used in every per-key table (RT offset = idx×8, keymap = idx×4).
`hid` is the default HID usage.

| Row | Keys (name = index) |
|---|---|
| 0 | Esc=0 F1=1 F2=2 F3=3 F4=4 F5=5 F6=6 F7=7 F8=8 F9=9 F10=10 F11=11 F12=12 · PrtSc=99 ScrLk=100 Pause=102 |
| 1 | `=16 1=17 2=18 3=19 4=20 5=21 6=22 7=23 8=24 9=25 0=26 -=27 ==28 Bksp=92 · Ins=103 Home=104 PgUp=105 |
| 2 | Tab=32 Q=33 W=34 E=35 R=36 T=37 Y=38 U=39 I=40 O=41 P=42 [=43 ]=44 \\=60 · Del=106 End=107 PgDn=108 |
| 3 | Caps=48 A=49 S=50 D=51 F=52 G=53 H=54 J=55 K=56 L=57 ;=58 '=59 Enter=76 |
| 4 | LShift=64 Z=65 X=66 C=67 V=68 B=69 N=70 M=71 ,=72 .=73 /=74 RShift=75 · Up=90 |
| 5 | LCtrl=80 Win=81 LAlt=82 Space=83 RAlt=84 Fn=85 Menu=86 RCtrl=87 · Left=88 Down=89 Right=91 |

87 keys in total. The indexes look like a 16-column switch matrix (row × 16 + col), with nav keys
moved to unused slots. Extraction script: written ad hoc from the layout function. The values above
were copied directly.

## 12. ⚠️ DO NOT SEND

**Firmware / OTA / bootloader / DFU:** the web bundle has **no** HID command for firmware updates.
"Update" only fetches `/update.json`, compares versions and downloads a **Windows .exe**
(`versionInfo.file_name`, line 63508; string "The upgrade package is only for Windows systems").
So there is nothing to implement here, and my driver will never send any command outside the
allow-list below. That includes not "probing" unknown IDs: an unknown command could be the
bootloader-entry command that the Windows updater uses.

**Why that risk is real:** another HE keyboard's web driver (Everglide AE64, see
`analysis/COMPARISON.md` §3) does a full firmware flash over its vendor HID config interface:
`08 01` reboot to bootloader, `08 02` write chunk, `08 03` verify, `08 04` boot. Its protocol is
unrelated to this one, but it shows that HE firmwares put bootloader entry on the *same* interface
this driver talks to. Those frames have no `0xAA` magic, so `assertAllowed` rejects them, and
regression tests check that.

Also never send these from my driver (they are not firmware commands, but they are destructive or
undocumented):

| Packet | Why |
|---|---|
| `AA 0F 05 …` | **Clears the Hall-sensor calibration**. Every key would need recalibrating. |
| `AA 64 …` / `AA 65 …` | Calibration enter/save. A bad save can make keys misfire. Only allow it behind an explicit, separate "Calibrate" flow, if ever. |
| `AA 66 …` / `AA 67 …` | Hidden, undocumented toggle |
| `AA 62 …` | Never used by the vendor; unknown |
| `AA 32 …` / `AA 42 …` | Music table; not used for this model |
| Any CMD not in the allow-list | Unknown. It could be bootloader entry. |
| **Interface `MI_03`, usage page `0xFF67`** | Second vendor interface, seen on the real board (2026-11-27). Output report 4097 B (4 KB + ID), feature report 65 B. The web app never uses it. The size suggests bulk/firmware transfer, probably the Windows updater. **Never open it**; the WebHID filter only matches `0xFF68`. |

**Allow-list for Phase 2:** `0x10`, `0x11`, `0x17` (reads), `0x21`, `0x27` (writes), `0x00` (end
marker). `0x0F FF` (factory reset) only behind a typed confirmation.

Beyond the command byte, `assertAllowed` also checks each packet's arguments. Table packets need
`LEN ≤ 56`, an offset that is a multiple of 56, and `offset + LEN ≤ table size` (a single-chunk
table only at offset 0). Simple commands must carry exactly their known parameters, with every other
byte zero.

## 13. Factory reset (read this before the first real write)

- **Over HID [C]:** `AA 0F FF 00 …` (64 B). This is what the official site's "Reset" button sends.
  It resets *all* settings (keymap, RT, lighting, macros) but **not** calibration (that is the
  separate `0F 05`).
- **Recovery path:** the official site keeps working and has the same Reset button. If my driver
  ever writes something bad, open `vter.driveall.cn`, connect and press Reset.
- **Hardware combo:** not in the web code. Check the ATO87 manual (often Fn + Esc held for
  3–5 s on these Sonix boards; **[G]**, unverified).

## 14. Related platforms checked

| Board / driver | Verdict | Evidence | [G] items resolved |
|---|---|---|---|
| Everglide AE64 (ae64.novaseele.com) | **Unrelated protocol** | VID `0x1CA6` / usage page `0xFFB0`; no `0xAA` magic; `[family, sub, …]` commands; per-key frames by row/col; µm units | None (0 confirmed, 0 contradicted). Polling guess downgraded to "unknown" |

Details: [analysis/COMPARISON.md](analysis/COMPARISON.md).
