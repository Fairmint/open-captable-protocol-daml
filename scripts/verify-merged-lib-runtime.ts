#!/usr/bin/env tsx
/**
 * Validates the merged `lib/` after codegen: required bundled paths exist, Node can load `lib/index.js`, and
 * `openCapTableDarPath` stays off the browser-safe root entry.
 */

import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { getErrorMessage } from './types';

const ROOT_DIR = path.join(__dirname, '..');
const LIB_DIR = path.join(ROOT_DIR, 'lib');

/**
 * Paths the merged lib must include: the OpenCapTable-v36 entry points, the hold pair, the sibling packages bundled by
 * scripts/bundle-local-packages.ts, and the stdlib `DA.Set` that `OcfIdShard.claimed` uses.
 */
const REQUIRED_RELATIVE_FILES = [
  'Fairmint/OpenCapTable/CapTable/module.js',
  'Fairmint/OpenCapTable/OcpFactory/module.js',
  'Fairmint/OpenCapTable/IssuerAuthorization/module.js',
  'Fairmint/OpenCapTable/StockLot/module.js',
  'Fairmint/OpenCapTable/NonStockSecurity/module.js',
  'Fairmint/OpenCapTable/OCF/StockHold/module.js',
  'Fairmint/OpenCapTable/OCF/StockHoldCancellation/module.js',
  'Fairmint/OpenCapTableApi/OcfObject/module.js',
  'Fairmint/OpenCapTableApi/RegisterContract/module.js',
  '__bundled__/OpenCapTableApi-v01/index.js',
  'DA/Set/Types/module.js',
  'openCapTableDarPath.js',
];

/**
 * OpenCapTable-v36 has no Splice dependency and no delivery-proof package; either tree in `lib/` means a stale bundle
 * config.
 */
const FORBIDDEN_RELATIVE_DIRS = [
  'Splice',
  'Fairmint/OpenCapTableDeliveryProof',
  '__bundled__/OpenCapTableDeliveryProof-v01',
];

function assertRequiredFiles(): void {
  for (const rel of REQUIRED_RELATIVE_FILES) {
    const abs = path.join(LIB_DIR, rel);
    if (!fs.existsSync(abs)) {
      throw new Error(`Missing required file in merged lib: ${rel}`);
    }
  }
  for (const rel of FORBIDDEN_RELATIVE_DIRS) {
    if (fs.existsSync(path.join(LIB_DIR, rel))) {
      throw new Error(`Unexpected lib/${rel} in merged lib (OpenCapTable-v36 does not depend on it)`);
    }
  }
}

function assertNodeLoadsLibIndex(): void {
  const result = spawnSync(process.execPath, ['-e', "require('./lib/index.js')"], {
    cwd: ROOT_DIR,
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
  });

  if (result.status !== 0) {
    const detail = [result.stderr, result.stdout].filter(Boolean).join('\n').trim();
    throw new Error(`Node could not require ./lib/index.js (exit ${result.status})\n${detail}`);
  }
}

/** The DAR helpers need `fs`, so they must stay off the root entry, which browsers load. */
function assertOpenCapTableDarSubpathAndRootSeparation(): void {
  const snippet = `
    const m = require('./lib/openCapTableDarPath');
    if (typeof m.resolveOpenCapTableDarPath !== 'function') process.exit(2);
    if (typeof m.getOpenCapTableDarPath !== 'function') process.exit(3);
    if (m.OPEN_CAP_TABLE_DAR_PATH_ENV !== 'OPEN_CAP_TABLE_DAR_PATH') process.exit(4);
    const idx = require('./lib/index.js');
    if (typeof idx.resolveOpenCapTableDarPath !== 'undefined') process.exit(5);
    if (typeof idx.getOpenCapTableDarPath !== 'undefined') process.exit(6);
    if (!idx.OCP_TEMPLATES || !idx.OCP_TEMPLATES.capTable) process.exit(7);
    if (!idx.OCP_TEMPLATES.issuerAuthorization) process.exit(11);
    if (!idx.OCP_TEMPLATES.ocpFactory) process.exit(12);
    if (!idx.OCP_TEMPLATES.stockLot || !idx.OCP_TEMPLATES.nonStockSecurity || !idx.OCP_TEMPLATES.stockClassSplits || !idx.OCP_TEMPLATES.ocfIdShard) process.exit(13);
    if (!idx.OCP_INTERFACES || !idx.OCP_INTERFACES.ocfObject || !idx.OCP_INTERFACES.registerContract) process.exit(14);
    if (!idx.Fairmint || !idx.Fairmint.OpenCapTable) process.exit(8);
    if (!idx.Fairmint.OpenCapTableApi) process.exit(16);
    if (typeof idx.OCP_DELIVERY_PROOF_TEMPLATES !== 'undefined' || typeof idx.Fairmint.OpenCapTableDeliveryProof !== 'undefined') process.exit(15);
    // The bundled sibling and the root namespace must be the same module objects, or decoders would diverge.
    const api = require('./lib/__bundled__/OpenCapTableApi-v01');
    if (api.Fairmint.OpenCapTableApi !== idx.Fairmint.OpenCapTableApi) process.exit(17);
    if (!/^[0-9a-f]{64}$/.test(api.packageId)) process.exit(18);
    if (typeof idx.Nft !== 'undefined') process.exit(9);
    if (typeof idx.CantonPayments !== 'undefined') process.exit(10);
  `;
  const result = spawnSync(process.execPath, ['-e', snippet], {
    cwd: ROOT_DIR,
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
  });

  if (result.status !== 0) {
    const detail = [result.stderr, result.stdout].filter(Boolean).join('\n').trim();
    throw new Error(
      `openCapTableDarPath / root index separation check failed (exit ${result.status})\nExpected lib/openCapTableDarPath.js; root index must omit DAR helpers (no fs in browser bundles).\n${detail}`
    );
  }
}

function main(): void {
  console.log('🔍 Verifying merged lib/ layout and Node load...\n');

  if (!fs.existsSync(LIB_DIR)) {
    console.error('❌ lib/ not found. Run npm run codegen first.');
    process.exit(1);
  }

  try {
    assertRequiredFiles();
    assertOpenCapTableDarSubpathAndRootSeparation();
    assertNodeLoadsLibIndex();
    console.log('✅ Merged lib/ checks passed (files, DAR subpath vs root separation, Node require).');
  } catch (error) {
    console.error('❌ verify-merged-lib-runtime failed:', getErrorMessage(error));
    process.exit(1);
  }
}

main();
