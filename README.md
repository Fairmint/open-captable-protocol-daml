# Open Cap Table Protocol DAML

This repository implements the
[Open Cap Format (OCF)](https://github.com/Open-Cap-Table-Coalition/Open-Cap-Format-OCF) as DAML
contracts for Canton. It also publishes generated JavaScript bindings and the built DARs as
[`@fairmint/open-captable-protocol-daml-js`](https://www.npmjs.com/package/@fairmint/open-captable-protocol-daml-js).

## Packages

[`multi-package.yaml`](multi-package.yaml) lists the DAML packages:

| Package               | What it holds                                                                                                                                                            |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `OpenCapTable-v36`    | The register: `OcpFactory`, `IssuerAuthorization`, the `CapTable` anchor, one contract per OCF record, and the `StockLot`, `StockClassSplits` and `OcfIdShard` contracts |
| `OpenCapTableApi-v01` | The reader interfaces `OcfObject` and `RegisterContract`, whose views hold only builtin types (OCF `object_type` strings), since an interface package is never upgraded  |
| `Test`                | Daml Script tests (not released)                                                                                                                                         |

OpenCapTable-v36 data-depends on `OpenCapTableApi-v01`, embeds it in its DAR and has no Splice
dependency. The interfaces' comments name OpenCapTable-v35, the line they shipped with; the package
never changes, so read them as the current register line (v36). Its design is
[ADR-040](https://github.com/Fairmint/dev-docs/blob/main/adrs/ADR-040-OCP-v35-Unbounded-Cap-Table.md).
v36 deploys to DevNet only; MainNet is out of scope. Older majors stay in [`dars/`](dars) and in git
history.

Two more directories belong to v36:

- [`ocf-extension/`](ocf-extension) holds the JSON schemas of the one Fairmint OCF extension: the
  `ocf.stock-hold` profile file (`TX_STOCK_HOLD` / `TX_STOCK_HOLD_CANCELLATION`), exported beside a
  strict OCF package, never in its Transactions file.
- [`test-vectors/v36.json`](test-vectors/v36.json) holds the vectors that the Daml tests, the SDK
  and apiv2 must all reproduce: derived IDs, claim hashes, the floor function (`floorMulDiv`), its
  scaling at an offset (`floorMulDivAt`), offset reduction (`offsetMod`, `addOffsetMod`),
  whole-ratio decisions (`wholeRatio`, `sameWholeRatio`) and split price division
  (`divRatioHalfEven`), with cases at the Decimal limit. `npm run test:vectors` recomputes them and
  checks the generated `TestVectors.daml`.

## IDs

An object ID is unique within its OCF `object_type`: a stakeholder and a stock class may both be
"1", two stakeholders may not. OCF states no wider rule and keeps each type's objects in their own
files. An operation that names an existing record therefore gives its type and ID (`ObjectKey`), and
a result's `records` are keyed the same way. A `TX_PLAN_SECURITY_*` alias is stored as its
`TX_EQUITY_COMPENSATION_*` type and shares that type's IDs. A security ID is unique across all
instruments, as OCF refers to a security without naming its type; the two are separate namespaces.

The register does not resolve a financing's references, which name no type
(`Financing.issuance_ids`), so an ID that two issuance types share is ambiguous there: the SDK
reports it.

## Stock lots

A stock issuance has one `StockLot` contract, from the update that writes the issuance until the
issuance is deleted or the book is torn down. It holds what the next event needs: holder, class,
quantity, vesting, the splits applied so far and the open holds. An event that ends the security (a
transfer, cancellation, repurchase, conversion, reissuance, consolidation or retraction) sets
`ended` on the lot and keeps the contract, so the register always knows that a security has ended,
by which record, and which lots that record wrote. A lot is replaced only by its successor, with
`seq` one higher. The register refuses to have two lots for one security, as a security ID is
claimed once.

- **Quantity.** The lot holds its issuance's quantity, brought through its class's splits up to
  `last_event_date`. Only splits change it. An event that takes a part ends the lot and writes the
  rest as a balance: a new security of the same class and holder, which the event names. An event on
  a whole lot writes no balance.
- **Records that leave the lot alone.** Acceptances, vesting starts and vesting events carry no
  quantity. They take any date and any stock security, open or ended. An acceleration changes the
  lot only when it vests by tranches; on a lot on vesting terms the TA states what has vested with
  `UpdateVestingSnapshot`.
- **Dates.** OCF orders no transactions on a security. An event that ends a lot may be dated before
  the lot's last event, or before its issuance, if no split of the class lies between the two dates
  and no hold was placed or canceled after it. An acceleration written after a later-dated one takes
  that one's shares first, so the lot vests less than in date order, never more; the SDK states the
  schedule in the same update with `UpdateCorrectLot`.
- **Shared results.** A conversion or reissuance may name a result it does not write: another
  instrument's security, or a stock lot that another event wrote (two certificates converted into
  one). A transfer writes every result, and its results hold exactly its quantity.

## Splits

A split is a plain record. It may take any date OCF allows, and recording, editing or deleting one
changes only its class's `StockClassSplits` list, never a lot. Each lot applies the splits it lacks
at its next event, in date order, by the shared floor function, and remembers which ones it applied.

If a split is recorded, edited or deleted on or before a lot's last event, that lot is **stale**: it
was brought to that date without the split. Every event that reads its quantity then fails until
`UpdateCorrectLot` brings the lot up to date from its issuance, so a stale quantity is never used.
The correction and the split may share an update, and an update that has the class's splits at hand
refuses to leave a lot it changed stale.

An issuance or event states its quantity in the units of its own date. The register does not rewrite
the records of a class when a split is recorded behind them. Which of them quoted pre-split figures
only the source data can tell, so the SDK lists the class's records dated on or after the split and
the writer corrects those. That includes valuations and per-share prices.

A split voids each open settlement hold placed before its date. The TA cancels a void hold and
places a new one.

## Corrections

`UpdateEdit` replaces a record under the same type and ID, and `UpdateDelete` removes it and
releases its IDs. The register brings the lots along and checks the result after the update's last
operation, so a correction may span several records:

- **An issuance.** Its lot follows its quantity, class, holder, date and vesting. After an
  acceleration or a snapshot the ledger cannot tell the new vesting, so the same update states it
  with `UpdateCorrectLot`. An issuance's deletion removes its lot, which must be open and never have
  been on hold.
- **An event that ended lots.** An edit cannot change its date, its securities or its outputs. When
  a quantity changes on the event, on a lot it ended or on one it wrote, the event's totals are
  checked again. Deleting the event reopens each lot it ended. The issuances of the lots it wrote
  are deleted in the same update, unless the shares are nowhere else: every lot they came from is
  deleted too, or a conversion or reissuance that stays results in them. A chain of events is
  deleted from its newest.
- **Holds.** Hold and settlement records are never corrected, because their numbers are what was
  held and paid for. So a security with hold history keeps its issuance, whose date does not move
  later. Once it had a settlement hold, the issuance's quantity does not shrink and its class stays.
  Its shares are not frozen: new records transfer, cancel, repurchase or convert them as usual once
  the hold is canceled or drawn.
- **Accelerations.** Editing or deleting one on a lot with tranches needs the lot's vesting in the
  same update.

The register cannot list records, so it cannot see what an update leaves out. The SDK checks that
every record dated after a new split was reviewed, that no acceleration is left behind on a deleted
issuance, and that a lot shared by several events still holds what they put into it. See
[`ocf-extension/`](ocf-extension) for how readers interpret holds.

## Install and use the package

```bash
npm install @fairmint/open-captable-protocol-daml-js
```

The browser-safe root entry point exports the generated `Fairmint.OpenCapTable` and
`Fairmint.OpenCapTableApi` namespaces, the bundled DAML standard-library types, and the entry-point
IDs:

```ts
import { Fairmint, OCP_INTERFACES, OCP_TEMPLATES } from '@fairmint/open-captable-protocol-daml-js';

OCP_TEMPLATES.capTable; // also ocpFactory, issuerAuthorization, stockLot, stockClassSplits, ocfIdShard
OCP_INTERFACES.ocfObject; // and registerContract: what readers filter by
```

The package also exposes stable subpaths for deployment metadata and the DARs:

```ts
import factories from '@fairmint/open-captable-protocol-daml-js/ocp-factory-contract-id.json';
import {
  getOpenCapTableDarPaths,
  resolveOpenCapTableDarPath,
} from '@fairmint/open-captable-protocol-daml-js/openCapTableDarPath';
```

The v36 `OcpFactory` is consumed by each authorization, so `ocp-factory-contract-id.json` records
each network's factory identity (`templateId`, `system_operator`, `factory_id`), not a contract ID.
Find the live factory with an active-contracts query for that template, filtered on both fields. A
network is absent until its factory is created.

The DARs are exported at `./opencaptable.dar` (OpenCapTable-v36) and `./opencaptable-api.dar`;
`getOpenCapTableDarPaths()` lists both in upload order. Check [`package.json`](package.json) for the
complete export map and [`scripts/test-imports.ts`](scripts/test-imports.ts) for the executable
package-surface contract. `resolveOpenCapTableDarPath` checks `OPEN_CAP_TABLE_DAR_PATH`, then the
packaged DAR, then optional local-checkout paths; see its
[source and options](scripts/npm-published-lib/openCapTableDarPath.ts) for exact resolution
behavior.

## Deployment

Every push to `main` publishes the npm package ([`publish.yml`](.github/workflows/publish.yml)) and
tags the commit `v<npm version>`. Publishing deploys nothing.

The ledger providers accept traffic only from allowlisted IPs, so the DARs are deployed by the
[Deploy OCP to ledger](https://github.com/Fairmint/canton/blob/main/.github/workflows/deploy-ocp-ledger.yml)
workflow of Fairmint/canton, from its allowlisted scripts box. Given an npm version, it:

1. checks out this repository at that version's `v<version>` tag, or at the commit on `main` its
   `ocp_daml_ref` input names (for a version published without its tag), and runs the deployment
   preflight of `npm run check:dar-version-policy` for each DAR, dependency first;
2. uploads and vets the published DARs on both DevNet participants and makes sure the OCP factory
   exists;
3. records each deployment as the annotated tag `dar-deploy/devnet/<package>/v<version>` on that
   commit.

Those tags are the deployment evidence the DAR version policy reads. `record_only` records them for
DARs that are already deployed. Record a factory identity the workflow reports in
[`generated/ocp-factory-contract-id.json`](generated/ocp-factory-contract-id.json).

No script in this repository writes to a ledger or participant. The participant-admin DAR removal
and force-vet scripts were removed; their last versions are in git history.

## Public documentation

The public [GitHub wiki](https://github.com/Fairmint/open-captable-protocol-daml/wiki) is the
canonical guide for contract architecture, OCF validation, development, testing, DAR backup, and
release policy. Each package's `daml.yaml`, [`multi-package.yaml`](multi-package.yaml),
[`package.json`](package.json), and [`scripts/`](scripts) remain the source of truth for current
versions, dependencies, and automation.

## Build and validate

Requires Node.js 22+ (see `@fairmint/canton-dev-tools`).

```bash
npm install
npx canton-dev-tools install-dpm-sdks
npm run build
npm test
```

`npm run build` generates `OpenCapTable-v36/daml/Fairmint/OpenCapTable/OcfRecords.daml` (the OCF
record dispatch, from `scripts/codegen/`), runs `prepare-build` into `generated/build/`, then builds
every package with `dpm`.

When generated bindings or the published npm surface are affected, also run:

```bash
npm run codegen
npm run verify-package
```

`npm run check:schema-gaps` compares the DAML types with the pinned OCF schemas (pass
`--ocf-schema-dir` unless `../ocp-canton-sdk/libs/Open-Cap-Format-OCF` is checked out) and with the
extension in `ocf-extension/`, whose schemas must amend no OCF schema.

The `replay-ocf-database` workflow rebuilds every cap table of the dev or production OCF database on
LocalNet. It only reads the database, behind the `development-data` and `production-data`
environments. Its scripts, and the cross-participant traffic scripts, drive the ledger through
`ocp-canton-sdk`, which does not support v36 yet, so they are not on `main`: give the workflow a
`target_sha` that has them. The last v34 commit that does is on `claude/replay-ocf-database-v34`.
The replay log names real portals and objects and is uploaded only encrypted.

See
[Development and Testing](https://github.com/Fairmint/open-captable-protocol-daml/wiki/Development-and-Testing)
for the generated-file boundary and specialized checks.
