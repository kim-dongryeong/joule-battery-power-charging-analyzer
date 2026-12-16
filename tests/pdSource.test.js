// 원본 USB PD 정보(PortControllerInfo·FedDetails) 파서 테스트 — `npm test`.
// 입력은 2026-12-04 이 맥(Apple 30W 연결)에서 받은 ioreg 출력을 필요한 키만 남겨 줄인 것.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePdSource, PDO_FLAG } from '../lib/battery.js';

const port = (rdo, pdos) => `{"PortControllerPDst"=0,"PortControllerActiveContractRdo"=${rdo},"PortControllerPortPDO"=(${pdos.join(',')}),"PortControllerNPDOs"=${pdos.filter(Boolean).length}}`;
const fed = (drp, ext) => `{"FedStateOfCharge"=0,"FedProductID"=0,"FedDesignCapacity"=0,"FedPdSpecRevision"=1,"FedVendorID"=0,"FedExternalConnected"=${ext},"FedDualRolePower"=${drp}}`;
const io = (ports, feds) => `  "PortControllerInfo" = (${ports.join(',')})\n  "FedDetails" = (${feds.join(',')})\n`;

test('계약 중인 포트를 골라 PDO·RDO·표시 비트·FedDetails를 읽는다(Apple 30W: Unconstrained만 켜짐)', () => {
  const r = parsePdSource(io(
    [port(0, [0, 0, 0]), port(1191336296, [134320428, 184620, 307400, 409750, 0]), port(0, [0])],
    [fed(0, 0), fed(0, 1), fed(0, 0)]));
  assert.equal(r.port, 1);
  assert.equal(r.rdo, 1191336296);
  assert.deepEqual(r.pdos, [134320428, 184620, 307400, 409750]);
  assert.equal(r.pdoFlags, PDO_FLAG.unconstrained);
  assert.equal(r.pdoFlags & PDO_FLAG.drp, 0);
  assert.equal(r.fed.dualRolePower, 0);
});

test('Dual-Role Power 비트(bit29)가 켜진 첫 PDO → pdoFlags에 drp', () => {
  const pdo0 = ((1 << 29) | (1 << 26) | (100 << 10) | 300) >>> 0;   // 5V 3A + DRP + USB Comm
  const r = parsePdSource(io([port(5, [pdo0, 184620])], [fed(1, 1)]));
  assert.equal(r.pdoFlags, PDO_FLAG.drp | PDO_FLAG.usbComm);
  assert.equal(r.fed.dualRolePower, 1);
});

test('계약 중인 포트가 없으면(비-PD 5V 등) null', () => {
  assert.equal(parsePdSource(io([port(0, [0])], [fed(0, 0)])), null);
  assert.equal(parsePdSource(''), null);
});

// 2026-12-17 이 맥에 Xtorm 67W 보조배터리(Fuel Series 5)를 연결했을 때의 실제 PDO 목록.
// 마지막 PDO(PPS)는 ioreg가 64비트 부호 없는 표기로 보여 주는데, Number로 읽으면 하위 비트가 깨졌다.
test('Xtorm 67W: PPS PDO를 정확히 읽고(BigInt 하위 32비트), 고정 전원·PPS를 사람이 읽는 값으로 푼다', () => {
  const pdos = [671191340, 184620, 246060, 307500, 409900, 416044, '18446744072662425916', 0, 0];
  const r = parsePdSource(io([port(1669640492, pdos)], [fed(1, 1)]));
  assert.equal(r.pdos[6], 0xC196213C);
  assert.equal(r.pdoFlags, PDO_FLAG.drp | PDO_FLAG.unconstrained);
  assert.deepEqual(r.offers.slice(0, 6), [
    { type: 'fixed', v: 5, a: 3 }, { type: 'fixed', v: 9, a: 3 }, { type: 'fixed', v: 12, a: 3 },
    { type: 'fixed', v: 15, a: 3 }, { type: 'fixed', v: 20, a: 3 }, { type: 'fixed', v: 20.3, a: 3 }]);
  assert.deepEqual(r.offers[6], { type: 'pps', minV: 3.3, maxV: 20.3, a: 3 });
});
