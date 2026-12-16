// Reads a single battery snapshot from macOS (ioreg + os load).
// No sudo, no special permissions required — only ioreg/ps and Node's os module.
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import fs from 'node:fs';
import { userDataDir } from './paths.js';

// timeout on every subprocess so a hung ioreg/pmset/ps can't freeze a sync caller (e.g. /api/live)
const EXEC = { encoding: 'utf8', timeout: 3000, maxBuffer: 8 * 1024 * 1024 };
function ioregRaw() {
  return execFileSync('ioreg', ['-rn', 'AppleSmartBattery', '-w0'], EXEC);
}

// NOTE: require spaces around '=' (\s+, not \s*). Top-level ioreg keys are
// printed as `"Key" = value`; the nested BatteryData blob uses `"Key"=value`
// (no spaces). Using \s* would match the blob's Voltage/CycleCount/etc FIRST.
function num(text, key) {
  const m = text.match(new RegExp('"' + key + '"\\s+=\\s+(-?\\d+)'));
  return m ? Number(m[1]) : null;
}

// Amperage / InstantAmperage are reported as UNSIGNED 64-bit. A discharging
// battery shows up as a huge number (e.g. 18446744073709551268) which is the
// two's-complement encoding of a negative value. Reinterpret as signed.
function signed64(text, key) {
  const m = text.match(new RegExp('"' + key + '"\\s+=\\s+(\\d+)'));
  if (!m) return null;
  let v = BigInt(m[1]);
  if (v >= (1n << 63n)) v -= (1n << 64n);
  return Number(v); // mA, negative = discharging
}

function bool(text, key) {
  const m = text.match(new RegExp('"' + key + '"\\s+=\\s+(Yes|No)'));
  return m ? m[1] === 'Yes' : null;
}

// ---- 용량(mAh) ---------------------------------------------------------------------------------
// Depth-1 integers of the nested `"BatteryData" = {…}` dict. Deeper dicts are skipped, so a
// same-named key inside one can't be picked up by mistake.
function batteryDataInts(io) {
  const at = io.search(/"BatteryData"\s+=\s+\{/);
  if (at < 0) return {};
  let depth = 0, flat = '';
  for (let k = io.indexOf('{', at); k < io.length; k++) {
    const c = io[k];
    if (c === '{') { depth++; continue; }
    if (c === '}') { if (--depth === 0) break; continue; }
    if (depth === 1) flat += c;
  }
  const out = {};
  for (const m of flat.matchAll(/"(\w+)"=(\d+)(?=,|$)/g)) out[m[1]] = Number(m[2]);
  return out;
}
// A value of 100 or less is a PERCENT scale, never a laptop battery's full capacity in mAh.
export const isMahCapacity = v => Number.isFinite(v) && v > 100;
// Where the mAh values live depends on the macOS version and the architecture:
//   macOS ≤26, Apple Silicon : top-level AppleRaw{Current,Max}Capacity, DesignCapacity
//   macOS 27 (seen 27.0.1)   : those keys are gone; BatteryData has RemainingCapacity /
//                              FullChargeCapacity / DesignCapacity / NominalChargeCapacity
//   Intel                    : top-level Current/MaxCapacity in mAh. On Apple Silicon the SAME keys
//                              are a 0–100 percent, so they count only when MaxCapacity > 100.
// rawCap and rawMax always come from ONE source: mixing sources would give a meaningless ratio.
// capSrc is set only for BatteryData; records without it use the older top-level keys.
export function readCapacity(io) {
  const bd = batteryDataInts(io);
  const mah = (...vs) => vs.find(isMahCapacity) ?? null;
  let rawCap = null, rawMax = null, capSrc = null;
  for (const [cap, max, src] of [
    [num(io, 'AppleRawCurrentCapacity'), num(io, 'AppleRawMaxCapacity'), null],
    [bd.RemainingCapacity, bd.FullChargeCapacity, 'BatteryData'],
    [num(io, 'CurrentCapacity'), num(io, 'MaxCapacity'), null],
  ]) {
    if (cap != null && isMahCapacity(max)) { rawCap = cap; rawMax = max; capSrc = src; break; }
  }
  const design = mah(num(io, 'DesignCapacity'), bd.DesignCapacity);
  const nominal = mah(num(io, 'NominalChargeCapacity'), bd.NominalChargeCapacity);
  const health = v => (v && design) ? +(v / design * 100).toFixed(1) : null;
  return { rawCap, rawMax, design, nominal, capSrc, healthPct: health(rawMax), healthNominalPct: health(nominal) };
}

// Low Power Mode is a powerd setting, not in the battery ioreg node. `pmset -g` prints the
// LIVE state as `lowpowermode <0|1>` (unlike `pmset -g custom`, which lists the configured
// value per power source). Returns true/false, or null if unreadable (older macOS).
function lowPowerMode() {
  try {
    const out = execFileSync('pmset', ['-g'], EXEC);
    const m = out.match(/^\s*lowpowermode\s+(\d+)/m);
    return m ? m[1] === '1' : null;
  } catch { return null; }
}

// Cheapest reliable "what's eating the battery" signal: top process by CPU.
function topProcess() {
  try {
    const out = execFileSync('ps', ['-A', '-c', '-r', '-o', '%cpu=', '-o', 'comm='], EXEC);
    const line = out.split('\n').find(l => l.trim());
    if (line) {
      const m = line.trim().match(/^([\d.]+)\s+(.+)$/);
      if (m) return { name: m[2], cpu: Number(m[1]) };
    }
  } catch { /* non-fatal */ }
  return { name: null, cpu: null };
}

// ---- 충전기(어댑터) 식별 ----------------------------------------------------------------------
// AdapterDetails can contain NESTED dicts (UsbHvcMenu's PD-contract entries), so a flat
// "[^}]*" regex truncates at the first inner '}' — extract the block with a brace counter.
function adapterBlockRaw(io) {
  const at = io.indexOf('"AdapterDetails" = {');
  if (at < 0) return '';
  const open = io.indexOf('{', at);
  let depth = 0;
  for (let k = open; k < io.length; k++) {
    if (io[k] === '{') depth++;
    else if (io[k] === '}' && --depth === 0) return io.slice(open + 1, k);
  }
  return '';
}
// FamilyCode → charging-technology class. Verified against the macOS SDK headers:
//   IOPM.h  kIOPSFamilyCode* = iokit_family_err(sub, n)
//   IOReturn.h  sub_iokit_usb = err_sub(1) → USB family = 0xE0004000+n
//               sub_iokit_pmu = err_sub(9) → 전용(AC) family = 0xE0024000+n
//   n: …8 USBCBrick · 9 USBCTypeC(5V 계약) · 10 USBCPD
// Macs never negotiate Samsung AFC / Qualcomm QuickCharge — such chargers appear as plain
// 5V USB here, which is also the physical truth of what the Mac can draw from them.
export function adapterTech(familyHex) {
  const f = parseInt(familyHex, 16);
  if (!Number.isFinite(f) || f === 0) return null;             // disconnected/unreported
  if (f === 0xE000400A) return 'usbc-pd';
  if (f === 0xE0004008 || f === 0xE0004009) return 'usbc-5v';  // Type-C 5V 계약(비-PD)
  if (f >= 0xE0004000 && f <= 0xE0004007) return 'usb';        // 구형 USB 호스트/전용 충전 포트
  if (f >= 0xE0024000 && f <= 0xE0024009) return 'dedicated';  // 전용 어댑터(구 MagSafe/AC 계열)
  return 'unknown';
}
export const TECH_LABEL = { 'usbc-pd': 'USB-C PD', 'usbc-5v': 'USB-C 5V', usb: 'USB(구형)', dedicated: '전용 어댑터', unknown: '미상' };
// Parse the full AdapterDetails into one object; null when nothing is connected/reported.
export function parseAdapter(io) {
  const blk = adapterBlockRaw(io);
  if (!blk) return null;
  const g = k => { const m = blk.match(new RegExp('"' + k + '"=(?:"([^"]*)"|(-?\\d+))')); return m ? (m[1] ?? Number(m[2])) : null; };
  // FamilyCode is sign-extended to unsigned 64-bit (> 2^53 — Number would LOSE PRECISION and
  // corrupt the code) → parse the digit string with BigInt and keep the meaningful low 32 bits.
  const famStr = (blk.match(/"FamilyCode"=(-?\d+)/) || [])[1] ?? null;
  const famRaw = famStr != null ? BigInt.asUintN(32, BigInt(famStr)) : null;
  const familyCode = famRaw != null ? famRaw.toString(16) : null;
  const hvcMenu = [];
  const hm = blk.match(/"UsbHvcMenu"=\(([\s\S]*?)\)/);   // the PD contracts the charger OFFERS
  if (hm) for (const e of hm[1].matchAll(/\{([^}]*)\}/g)) {
    const gv = k => { const m2 = e[1].match(new RegExp('"' + k + '"=(-?\\d+)')); return m2 ? Number(m2[1]) : null; };
    const mv = gv('MaxVoltage'), ma = gv('MaxCurrent');
    if (mv != null && ma != null) hvcMenu.push({ v: mv / 1000, a: ma / 1000 });
  }
  const watts = g('Watts');
  if (!watts && !famRaw) return null;   // disconnected: Watts 0/absent + FamilyCode 0 (0n is falsy)
  return {
    watts,                                                                       // 협상 계약 정격 W
    voltage: g('AdapterVoltage') != null ? g('AdapterVoltage') / 1000 : null,    // 협상 전압 V
    current: g('Current') != null ? g('Current') / 1000 : null,                  // 협상 전류 A
    adapterId: g('AdapterID'),
    familyCode,
    tech: adapterTech(familyCode),
    name: g('Name') || g('Description') || null,          // Apple 정품·인증 충전기만 채워짐
    manufacturer: g('Manufacturer') || null,
    hvcIndex: g('UsbHvcHvcIndex'),
    hvcMenu,
    isWireless: /"IsWireless"=Yes/.test(blk),
    // 개체(현물) 식별 증거 — 서드파티 충전기가 흔히 채우는 후보들. name/manufacturer만으론 같은
    // 모델의 서로 다른 실물을 구분 못 하므로 (b) 충전기 개체 식별을 위해 원문째로 함께 보존한다.
    serial: g('Serial'),
    hwVersion: g('HwVersion'),
    fwVersion: g('FwVersion'),
    description: g('Description'),
    rawDetails: blk.trim(),        // AdapterDetails 블록 원문(트림) — 위 필드들이 못 잡아낸 값도 여기 남는다
    pd: parsePdSource(io),         // 원본 PDO·표시 비트·FedDetails — 보조배터리 판정 근거(2026-12-04)
  };
}

// ---- 원본 USB PD 정보(포트 컨트롤러) ----------------------------------------------------------
// AdapterDetails.UsbHvcMenu는 macOS가 가공한 전압·전류 목록뿐이다. 충전기가 보낸 원본 PDO(전원 데이터
// 객체)는 PortControllerInfo[포트].PortControllerPortPDO에 있고, 첫 PDO(5V 고정 전원)의 상위 비트에
// 충전기 성격을 알려 주는 표시가 들어 있다(USB PD 규격 Fixed Supply PDO):
//   bit29 Dual-Role Power  — 전원을 주기도 받기도 하는 기기(보조배터리·노트북 등). 벽 충전기는 보통 0.
//   bit28 USB Suspend Supported · bit27 Unconstrained Power(외부 전원에 연결돼 전력 제약 없음, 벽 충전기가 보통 1)
//   bit26 USB Communications Capable · bit25 Dual-Role Data
// pdoFlags = (PDO0 >>> 25) & 0x1f 로 이 다섯 비트를 한 숫자로 저장한다(bit4 = Dual-Role Power).
export const PDO_FLAG = { drd: 1, usbComm: 2, unconstrained: 4, suspend: 8, drp: 16 };
function topLevelDicts(s) {   // "({..},{..})" 안의 최상위 {} 블록들
  const out = []; let depth = 0, start = -1;
  for (let k = 0; k < s.length; k++) {
    if (s[k] === '{') { if (depth++ === 0) start = k + 1; }
    else if (s[k] === '}' && --depth === 0) out.push(s.slice(start, k));
    else if (s[k] === ')' && depth === 0) break;
  }
  return out;
}
function u32(str) {
  const t = String(str).trim();
  if (!/^-?\d+$/.test(t)) return null;
  return Number(BigInt.asUintN(32, BigInt(t)));
}
// PDO 한 개를 사람이 읽는 값으로 푼다(USB PD 규격). 고정 전원: 50mV·10mA 단위. PPS(프로그래머블 전원):
// 100mV·50mA 단위로 최소~최대 전압과 최대 전류. 그 밖의 종류는 type만 남긴다.
export function decodePdo(u) {
  const kind = u >>> 30;
  const r2 = x => Math.round(x * 100) / 100;
  if (kind === 0) return { type: 'fixed', v: r2(((u >>> 10) & 0x3ff) * 0.05), a: r2((u & 0x3ff) * 0.01) };
  if (kind === 1) return { type: 'battery' };
  if (kind === 2) return { type: 'variable' };
  if (((u >>> 28) & 3) === 0) return { type: 'pps', minV: ((u >>> 8) & 0xff) / 10, maxV: ((u >>> 17) & 0xff) / 10, a: r2((u & 0x7f) * 0.05) };
  return { type: 'apdo' };   // EPR AVS 등
}
function arrayOfDicts(io, key) {
  const at = io.indexOf('"' + key + '" = (');
  return at < 0 ? [] : topLevelDicts(io.slice(io.indexOf('(', at) + 1));
}
export function parsePdSource(io) {
  const ports = arrayOfDicts(io, 'PortControllerInfo');
  const i = ports.findIndex(p => +((p.match(/"PortControllerActiveContractRdo"=(\d+)/) || [])[1] || 0) !== 0);
  if (i < 0) return null;                                  // PD 계약 중인 포트 없음(비-PD 5V 등)
  const p = ports[i];
  const rdo = +p.match(/"PortControllerActiveContractRdo"=(\d+)/)[1];
  // PDO는 32비트 값인데 ioreg는 최상위 비트가 1인 값(PPS 같은 확장 PDO, 0xC…)을 64비트 음수의 부호 없는 표기
  // (18446744072662425916 등)로 보여 준다. Number로 바로 바꾸면 2^53을 넘어 하위 비트가 깨지므로(2026-12-17 발견),
  // BigInt로 읽어 하위 32비트만 남긴다.
  const pdos = ((p.match(/"PortControllerPortPDO"=\(([^)]*)\)/) || [])[1] || '')
    .split(',').map(u32).filter(n => n != null && n > 0);
  const pdo0 = pdos[0];
  // 첫 PDO가 고정 전원(bit31..30 = 00)일 때만 표시 비트가 정의된다.
  const pdoFlags = pdo0 != null && (pdo0 >>> 30) === 0 ? (pdo0 >>> 25) & 0x1f : null;
  let fed = null;
  const fd = arrayOfDicts(io, 'FedDetails')[i];
  if (fd) {
    const f = k => { const m = fd.match(new RegExp('"Fed' + k + '"=(-?\\d+)')); return m ? Number(m[1]) : null; };
    fed = { vendorId: f('VendorID'), productId: f('ProductID'), dualRolePower: f('DualRolePower'),
      designCapacity: f('DesignCapacity'), stateOfCharge: f('StateOfCharge'), pdSpecRevision: f('PdSpecRevision') };
  }
  return { port: i, rdo, pdos, offers: pdos.map(decodePdo), pdoFlags, fed };   // offers: 사람이 읽는 PDO(고정·PPS) — 증거용
}

// ---- 배터리 상태(컨디션) -------------------------------------------------------------------------
// macOS's OWN verdict, never Joule's guess. The JSON value is a language-independent key; the mapping
// matches macOS's string table (SPPowerReporter Localizable.loctable, macOS 27.0.1):
//   Good → 정상 · Fair / Poor / Check Battery → 서비스가 권장됨
// Missing, unreadable or unknown values → 확인할 수 없음. "Couldn't read it" must never become "정상".
export const CONDITION_UNKNOWN = '확인할 수 없음';
const CONDITION_LABEL = new Map([['Good', '정상'], ['Fair', '서비스 권장'], ['Poor', '서비스 권장'], ['Check Battery', '서비스 권장']]);
export function parseCondition(jsonText) {
  try {
    for (const item of JSON.parse(jsonText).SPPowerDataType) {
      const v = item?.sppower_battery_health_info?.sppower_battery_health;
      if (v != null) return CONDITION_LABEL.get(v) ?? CONDITION_UNKNOWN;
    }
  } catch { /* not the expected JSON */ }
  return CONDITION_UNKNOWN;
}
function batteryCondition() {
  try { return parseCondition(execFileSync('system_profiler', ['-json', 'SPPowerDataType'], EXEC)); }
  catch { return CONDITION_UNKNOWN; }
}
// Joule's own notice, kept apart from macOS's verdict. 80% is Joule's threshold, not a published Apple one.
export const LOW_CAPACITY_PCT = 80;
export const isLowCapacity = healthPct => healthPct != null && healthPct < LOW_CAPACITY_PCT;

// Slow-changing extras (condition, serial, design cycles, adapter, optimized-charging "on hold").
// Read on demand (popover open), NOT into every 60s sample — a serial string ×40k records is waste.
export function detail() {
  const io = ioregRaw();
  const dict = key => (io.match(new RegExp('"' + key + '"\\s+=\\s+\\{([^}]*)\\}')) || [])[1] || '';
  // handle quoted values that contain commas ("Apple, Inc. USB-C") and unquoted numbers
  const inDict = (blk, k) => { const m = blk.match(new RegExp('"' + k + '"=(?:"([^"]*)"|([^,}]*))')); return m ? (m[1] ?? m[2]) : undefined; };
  const { healthPct } = readCapacity(io);
  // Manufacture date: the Smart-Battery format packs it in 16 bits ((year-1980)<<9 | month<<5 | day).
  // Newer Apple Silicon reports a large opaque value instead (and the serial is randomized) →
  // manufacture date is unavailable, exactly as coconutBattery notes for new devices.
  let manufactureDate = null, ageDays = null;
  const mdRaw = +((io.match(/"ManufactureDate"=(\d+)/) || [])[1]);
  if (mdRaw > 0 && mdRaw <= 0xffff) {
    const day = mdRaw & 0x1f, month = (mdRaw >> 5) & 0xf, year = 1980 + (mdRaw >> 9);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      manufactureDate = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      ageDays = Math.max(0, Math.round((Date.now() - Date.parse(manufactureDate)) / 86400000));
    }
  }
  const adp = parseAdapter(io);   // 충전기 식별(기술·계약·제공 프로필) — 레거시 필드도 여기서 파생
  const cd = dict('ChargerData');
  const notCharging = +inDict(cd, 'NotChargingReason') || 0;
  // NotChargingReason is also non-zero simply when on battery, or at 100% — "on hold" (optimized
  // charging) is specifically: plugged in, explicitly NOT charging, below 100%, with a reason set.
  const acNow = bool(io, 'ExternalConnected'), chgNow = bool(io, 'IsCharging'), fullNow = bool(io, 'FullyCharged');
  return {
    serial: (io.match(/"Serial"\s+=\s+"([^"]+)"/) || [])[1] || null,
    condition: batteryCondition(),         // macOS's verdict, or 확인할 수 없음
    lowCapacity: isLowCapacity(healthPct), // Joule's own capacity notice (full-charge basis)
    designCycleCount: num(io, 'DesignCycleCount9C') ?? num(io, 'DesignCycleCount70'),
    manufactureDate,        // "YYYY-MM-DD" or null (unavailable on new randomized-serial Macs)
    ageDays,
    adapterWatts: adp?.watts ?? null,
    adapterName: adp?.name ?? null,
    adapterVoltage: adp?.voltage ?? null,
    adapter: adp,   // full identification — 기술(PD/5V)·계약 V×A·제공 프로필(UsbHvcMenu)·제조사
    onHold: acNow === true && chgNow === false && fullNow !== true && notCharging !== 0, // optimized charging hold
  };
}

// Merge the running app's live SMC bridge into a sample when fresh. SMC is only readable by the Rust
// tray app, which publishes live-smc.json every ~2s with BOTH the instantaneous reading AND a rolling
// 60-second average (∫W dt / 60s). No app running → ioreg only.
//   useAvg=false (default, /api/live popover) → instantaneous (real-time "now").
//   useAvg=true  (the recorder) → the 1-minute average, so a per-minute record integrates to the true
//                energy for that minute (a 0.1s spike no longer counts as a full minute at that power).
export function applyLiveSMC(s, useAvg = false) {
  try {
    const smc = JSON.parse(fs.readFileSync(`${userDataDir()}/live-smc.json`, 'utf8'));
    if (!smc || Date.now() / 1000 - smc.at >= 6) return s;      // stale/missing → leave ioreg-only
    const pick = (avgK, instK) => (useAvg && smc[avgK] != null) ? smc[avgK] : smc[instK];
    const sysW = pick('systemWAvg', 'systemW');                 // SMC PSTR: total system draw
    const adpW = pick('adapterWAvg', 'adapterW');               // SMC PDTR: adapter input
    if (smc.tempC != null) s.tempC = smc.tempC;
    if (sysW != null) s.systemW = sysW;
    if (adpW != null) s.adapterW = adpW;
    // raw inputs kept so every measurement METHOD can be shown/derived downstream (popover compare, tooltip, graph)
    if (smc.batteryW != null) s.ppbrW = pick('batteryWAvg', 'batteryW');   // SMC PPBR (discharge power; ~0 charging)
    if (smc.dcInV != null) s.dcInV = smc.dcInV;                 // SMC VD0R: measured DC-in voltage
    if (smc.dcInA != null) s.dcInA = smc.dcInA;                 // SMC ID0R: measured DC-in current
    s.smc = true;
    // battery power via ENERGY BALANCE: adapter_in − system (+ charge / − discharge). The SMC "battery"
    // key (PPBR) reads ~0 while charging, so it is NOT the charge power — the surplus adapter−system is.
    // (Verified vs the actual %-gain rate: ioreg 1178mA·12.4V≈14.6W ≈ adapter−system, PPBR said 0.9W.)
    if (sysW != null) {
      // preserve raw ioreg V×I (signed) before overwriting powerW with the balance. Guard against a
      // SECOND applyLiveSMC pass (the recorder runs instant-in-sample() THEN avg) clobbering the raw
      // ioreg with the already-computed balance — capture once, keep the first (true ioreg) value.
      if (s.ioregW == null) { s.ioregW = s.powerW; s.ioregA = s.amperage; }
      const signed = (adpW ?? 0) - sysW;
      s.powerW = +signed.toFixed(3);
      s.watts = +Math.abs(signed).toFixed(3);
      if (s.voltage) s.amperage = Math.round(signed / s.voltage * 1000);
      s.batLive = true;
    }
  } catch { /* no bridge / app not running → ioreg only */ }
  return s;
}

export function sample(now = Date.now()) {
  const io = ioregRaw();
  // guard against empty/garbage ioreg output (e.g. no battery) instead of
  // silently writing an all-null record every minute
  if (!io || !io.includes('AppleSmartBattery') || !/"Voltage"\s+=/.test(io)) {
    throw new Error('unexpected ioreg output — battery not found?');
  }

  const voltageMv = num(io, 'Voltage');
  const voltage = voltageMv != null ? voltageMv / 1000 : null;               // V
  const amperage = signed64(io, 'Amperage') ?? signed64(io, 'InstantAmperage'); // mA, <0 discharge
  const powerW = (voltage != null && amperage != null) ? voltage * amperage / 1000 : null; // signed W

  const { rawCap, rawMax, design, nominal, capSrc, healthPct, healthNominalPct } = readCapacity(io);
  // macOS 27 has neither key (seen on 27.0.1), so without the SMC bridge tempC stays null.
  // SMC-bridge temperatures (applyLiveSMC) are unaffected.
  const tempRaw = num(io, 'Temperature') ?? num(io, 'VirtualTemperature'); // centi-°C

  // % : CurrentCapacity is 0–100 on Apple Silicon; on Intel it may be mAh → derive from rawCap/rawMax.
  let pct = num(io, 'CurrentCapacity');
  if (pct != null && pct > 100 && rawMax) pct = Math.round((rawCap / rawMax) * 100);

  const load = os.loadavg();
  const ncpu = os.cpus().length;
  const tp = topProcess();

  const rec = applyLiveSMC({
    t: Math.round(now / 1000),
    iso: new Date(now).toISOString(),
    pct,                                             // displayed %  (0–100, arch-normalized)
    rawCap,                                          // mAh now
    rawMax,
    design,
    nominal,                                         // mAh; health from it is close to what macOS shows (Apple's formula is private)
    healthPct,                                       // rawMax / design
    healthNominalPct,                                // nominal / design
    ...(capSrc ? { capSrc } : {}),
    voltage: voltage != null ? +voltage.toFixed(3) : null,
    amperage,                                        // mA signed
    powerW: powerW != null ? +powerW.toFixed(3) : null,   // signed: <0 discharging
    watts: powerW != null ? +Math.abs(powerW).toFixed(3) : null, // magnitude of power flow
    cycles: num(io, 'CycleCount'),
    tempC: tempRaw != null ? +(tempRaw / 100).toFixed(2) : null,
    ac: bool(io, 'ExternalConnected'),               // true = plugged in
    charging: bool(io, 'IsCharging'),
    full: bool(io, 'FullyCharged'),
    lowPower: lowPowerMode(),                         // Low Power Mode on/off (null if unreadable)
    // TimeRemaining: 65535 = "still calculating"; filter that + negatives to null
    timeRemain: (() => { const t = num(io, 'TimeRemaining'); return (t == null || t < 0 || t >= 65535) ? null : t; })(),
    loadPct: ncpu ? +((load[0] / ncpu) * 100).toFixed(1) : null, // 1-min load / cores
    load1: +load[0].toFixed(2),
    ncpu,
    topProc: tp.name,
    topProcCpu: tp.cpu,
  });
  // Adapter NOMINAL rating (ioreg AdapterDetails: Watts / AdapterVoltage) — the "공칭/정격" numbers,
  // recorded only when plugged in so the viewer can compare them against SMC's measured PDTR/VD0R/ID0R.
  // (Reuses the ioreg blob already read above — no extra subprocess.)
  if (rec.ac) {
    // charger IDENTITY per minute while plugged in, so the charge stats can be split per charger
    // profile (Serial is skipped — privacy + waste). Reuses the ioreg blob already read above.
    const adp = parseAdapter(io);
    if (adp) {
      if (adp.watts != null) rec.adapterWnom = adp.watts;                    // 정격 W (계약)
      if (adp.voltage != null) rec.adapterVnom = +adp.voltage.toFixed(3);    // 협상 전압 V
      if (adp.current != null) rec.adapterAnom = adp.current;                // 협상 전류 A
      if (adp.adapterId != null) rec.adapterId = adp.adapterId;
      if (adp.familyCode) rec.familyCode = adp.familyCode;                   // hex, 기술 판별의 근거
      if (adp.name) rec.adapterName = adp.name;
      // 첫 PDO 표시 비트(PDO_FLAG) — 같은 전압 목록을 쓰는 보조배터리와 벽 충전기를 분 단위로 구분하는 근거
      if (adp.pd && adp.pd.pdoFlags != null) rec.pdoFlags = adp.pd.pdoFlags;
    }
  }
  return rec;
}
