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
