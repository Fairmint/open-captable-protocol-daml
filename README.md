# Open Cap Table Protocol DAML

This repository implements the
[Open Cap Format (OCF)](https://github.com/Open-Cap-Table-Coalition/Open-Cap-Format-OCF) as DAML
contracts for Canton. It also publishes generated JavaScript bindings and the built DARs as
[`@fairmint/open-captable-protocol-daml-js`](https://www.npmjs.com/package/@fairmint/open-captable-protocol-daml-js).

## Packages

[`multi-package.yaml`](multi-package.yaml) lists the DAML packages:

| Package               | What it holds                                                                                                                                                             |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OpenCapTable-v36`    | The register: `OcpFactory`, `IssuerAuthorization`, the `CapTable` anchor, one contract per OCF record, and the `StockSecurity`, `StockClassEpoch` and `OcfIdShard` states |
| `OpenCapTableApi-v01` | The reader interfaces `OcfObject` and `RegisterContract`, whose views hold only builtin types (OCF `object_type` strings), since an interface package is never upgraded   |
| `Test`                | Daml Script tests (not released)                                                                                                                                          |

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
- [`test-vectors/v35.json`](test-vectors/v35.json) holds the vectors that the Daml tests, the SDK
  and apiv2 must all reproduce: derived IDs, claim hashes, the floor function (`floorMulDiv`), its
  scaling at an offset (`floorMulDivAt`), offset reduction (`offsetMod`, `addOffsetMod`),
  whole-ratio decisions (`wholeRatio`, `sameWholeRatio`) and split price division
  (`divRatioHalfEven`), with cases at the Decimal limit. v36 keeps the ID scheme v35 introduced, so
  the shared file keeps its name. `npm run test:vectors` recomputes them and checks the generated
  `TestVectors.daml`.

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

## Holds and splits

A security's stock issuance that a hold names is never deleted from the history. That does not
freeze its shares: once the hold is cancelled or drawn, new records transfer, cancel, repurchase or
convert them as usual. OCF history only grows, so the issuance stays in the file for good. Hold
records are never corrected by the writer; see [`ocf-extension/`](ocf-extension) for the reading
rules.

A lot is stated at its `last_event_date`, and a dated event that carries a quantity, or a hold
event, brings it to its own date, applying its class's splits in between. Acceptances and vesting
starts and events carry no quantity: they take any date OCF allows and leave the lot's date alone,
so one in the future does not put today's holds out of reach. For the same reason an acceleration
does not date a lot that is fully vested or vests by tranches, unless a split lies between; on a lot
on vesting terms it does, as a snapshot does, and while a hold is open the register refuses one
after the ledger date. An acceleration or a terminal event may be dated before the lot's last event,
a terminal event even before its issuance. An acceleration dated before a split the lot has taken is
scaled by it; a terminal event dated so is refused until the SDK restates the lot to a date before
the split (`RestateSetState`, with its issuance among the inputs), which an open hold prevents, as
does a hold placed or lifted after the event's date, or an issuance itself dated on or after the
split: correct one of the two dates first. A retraction carries no quantity, so for it a split
between does not matter. On a lot that vests by tranches, an acceleration written after a
later-dated one takes that one's shares first, so the lot vests less than in date order, never more:
the SDK restates its vesting in the same write.

No event changes a live lot's quantity, only splits do, so a correction keeps the lot and its stock
issuance in step: the lot holds the issuance's quantity brought through its class's splits since,
for the same stakeholder, in the same class and not dated before it. To correct one, give both and
correct them together (`RestateEdit` and `RestateSetState`); for a lot that has ended, give the
record that consumed it instead of its state. Two corrections are therefore not possible and are
made with new records: a smaller quantity for a lot that ever carried a settlement hold, whose
issuance may not shrink (cancel the difference), and another quantity or stakeholder for a lot that
a trade wrote, whose issuance is never edited. The register does not compare vesting; the SDK does.

A stock event is deleted whole, in one restatement: each lot it consumed is recreated or its
issuance deleted, and the lots it wrote go too, unless every lot it consumed goes and no event
deleted with it wrote one, or a conversion or reissuance that stays results in the lot too (give it,
with the shard covering its `unwritten_output` mark). To collapse a chain of events onto its last
lot, delete it from its start, one event an update. A stock issuance whose lot a record consumed is
deleted only with that record. So an event that wrote an issuance under a register-chosen ID is
never deleted, and one whose output has hold history and no other event is not deleted while its
source comes back; correct them with new records. Delete a lot's accelerations with its issuance:
the register cannot see one left behind, which is on no lot. It can still be deleted later, with the
shard covering the security's `retired_output` mark or its released ID.

To write an event again under the same security IDs after its lot moved on, recreate that lot with
`derived_ids` False, end it and delete its issuance, all in the restatement that deletes the record
that consumed it. The ledger cannot check a recreated state, so the SDK gives a `seq` above every
one the security used, those of the write that ended it included, and `derived_ids` True when the
ended state has it or an ID, an object's or a security's, was ever derived from the security: one
derived in the write that ended it is in no state on the ledger, and one of a record since deleted
would be derived a second time once the security starts again at seq 0. When in doubt, give True and
write the corrected lot under a new security ID.

The register refuses an incomplete deletion, not every wrong correction. Before the write, the SDK
checks that:

- an event's figures still add up after an edit of one of them;
- an output moved across a split was brought into the new units;
- after an update that deletes an event, the class's live lots total what the corrected records
  give: a lot kept in one correction may come back at its source in a later one, and the register
  cannot link the two;
- the quantity of a lot several events result in is corrected in the update that deletes one of
  them: the register does not know how much of it came from each.

Several conversions or reissuances may result in one stock lot. One of them writes it, whole, and
the others name it. A split window that finds their sources in different units (one stated, one
scaled) has no single way to settle that lot, and the register does not see it: the SDK checks for
it before the first settlement, and for one event whose source and named lot are in different units.
Transfers do not share a lot: OCF issues each transferee's shares anew, and the lots a transfer
writes hold exactly its quantity.

A split may take any date OCF allows: backdated, in the future, on another split's date or before
it. Recording one on its frozen class opens a split window, closed by `UpdateUnfreezeClass`. While
it is open nothing else in the class that carries a quantity is written, and no such record of the
class is corrected (`RestateEdit` and `RestateDelete` refuse its issuances, the events and
accelerations on its securities, the events of any class that wrote one of them and its splits while
it is frozen, since a correction creates the record's contract again; and while the event stays,
`RestateDelete` keeps the issuance of a lot such an event consumed or wrote, and `RestateEdit` its
class when the event is a consolidation, as its settlement or its lineage root's reads it. An output
written under a writer-chosen issuance ID carries a `written_output` mark while its event stays, so
deleting that issuance needs the event among the inputs, and its security ID then stays claimed for
good (`retired_output`), so no other record writes the security for the event's settlement to scale;
a balance a whole event only named, shown by its `unwritten_balance` mark, unless the event also
wrote it as a resulting security, and a security a conversion or reissuance named as a result and
did not write (another instrument's, or a stock lot another event wrote), shown by its
`unwritten_output` mark, are no lots of the event even when another issuance holds that security
ID), so the records and states written before the split and dated on or after it are a closed set.
The exceptions are a valuation (restated by hand if its price was pre-split, below) and acceptances
and vesting starts and events, which carry no quantity: they may be corrected in the window, and
written there on a lot that has ended or on a grant or warrant. On a live lot of C they change its
state, which the freeze refuses until the unfreeze. The `SplitUnits*` corrections of
`CapTable_Update` settle each of them once, under its own ID, by the register's arithmetic
(`SplitUnits.daml`). The register cannot list records, so the writer (the SDK) checks the set is
complete before it unfreezes.

### Writer procedure for a split S of class C, dated Ds

1. Use one `CapTable_Update` where it fits: `UpdateFreezeClass`, the split, the settlements, then
   `UpdateUnfreezeClass`. A settlement that aborts then leaves no split behind. Nothing of C goes
   before the freeze in that update: the register refuses any stock state change, in any class,
   ahead of it, and any record written or corrected ahead of it that carries a quantity of C (an
   issuance of C, or an event or acceleration on a lot of C). As it cannot tell the class of a
   security whose issuance is not in the write, it also refuses any record ahead of it on one, such
   as an acceleration on a lot created later in the update, or a correction of an event whose
   output's issuance a correction deleted (a balance or a result an event named but did not write,
   shown by its mark, is no lot of the event). Otherwise write the freeze and the split first, the
   settlements in later writes, and the unfreeze last. Each split takes its own window: while one is
   open the register refuses another split of C, so record consecutive splits in separate freeze and
   unfreeze cycles. Once a window has settled anything, put the next freeze of C in a later update:
   the freeze refuses a state or a scaled record the update already wrote, a closed settlement
   hold's included.
2. Before the first settlement commits, check that every settlement can run. Each of these aborts,
   and nothing settles or corrects the record while C is frozen: withdraw the split and unfreeze C,
   then restate it by hand:
   - a scaled issuance with share numbers;
   - a transfer with an output in another class;
   - a consolidation whose sources are rooted on both sides of Ds, or a scaled one of several
     securities under a ratio that is not a whole number (its settled sources would no longer sum to
     it), when it or its result is dated on or after Ds (one dated before Ds with its result stays
     as written, and the result takes S on its own; its sources, if settled, may sum up to 10^-10
     each below it);
   - a consolidation whose sources are in more than one stock class, with a source or its result in
     C: neither it nor its result can be settled;
   - an event dated on or after Ds in a stated lineage with an output dated before Ds, or one dated
     before Ds in a stated lineage with an output dated on or after Ds;
   - an event in a scaled lineage with an output in C dated before Ds, under a ratio that is not a
     whole number (that output is read on its own, so the pieces might no longer sum to the scaled
     source; the register refuses every such event, even one that would conserve);
   - a cancellation, repurchase or conversion dated before Ds with its balance in C dated on or
     after Ds, under a ratio that is not a whole number (what it took is never scaled, so the
     balance would take a floor remainder above f(balance));
   - a transfer, cancellation, repurchase, conversion or acceleration dated before Ds, or a
     consolidation or reissuance dated before Ds with a result in C dated before Ds, on a security
     whose issuance is dated on or after Ds, when that issuance is stated, or is scaled at an offset
     other than 0 under a ratio that is not a whole number (an acceleration only when the issuance
     is stated and names tranches or vesting terms): S applies to the record, or to the result, on
     its own, so it would no longer read in its source's units. The register refuses the issuance's
     settlement for each but an acceleration and a reissuance into a stock lot it only named (a
     primary issuance or another event's), by the inputs step 3 asks for: the check for that
     reissuance is the SDK's, or the lot would take S on shares already stated after it. Those
     inputs do not date an acceleration, which takes no shares, so it is refused only when it is
     among the inputs, and the check for one left out is the SDK's: it would read in other units
     than its lot, though no share count would change. A retraction, an acceptance, a vesting start
     or event, and a consolidation or reissuance with no result in C carry no quantity of C, so they
     do not stop the settlement, whatever their date;
   - a positive quantity that floors to zero (`scaleAt`, mirrored by the `floor_mul_div_at`
     vectors); vesting tranches that all floor to zero do not abort, and the lot then vests nothing;
   - a scaled issuance whose tranches total 10^28 shares or more once scaled, beyond a Decimal
     (tranches within its quantity never do);
   - a scaled record (a settlement hold's included) or state that already took another split of C
     recorded before S and dated after Ds, on or before the record's date or the state's
     `last_event_date`, when either ratio is not a whole number: settlement would apply S after that
     split, while a lot that never moved takes both in date order, and the floors do not commute.
     Whole ratios commute for quantities but not for per-share prices, which are rounded half-even
     at each split ($1 by 2:1 then 3:1 is 0.1666666667, in date order 0.1666666666), so such a
     record that carries a price (a stock issuance, a repurchase) is refused too unless the price is
     zero, either ratio is 1:1, or both ratios are the same number (two 2:1 splits divide alike in
     either order). The remedy differs: withdraw S and record it dated on or after that split, or
     rebuild the book in date order;
   - an event with an output it wrote (a resulting or balance security with no `unwritten_output` or
     `unwritten_balance` mark for the event) that has no issuance, such as one a correction deleted
     after the event was written (outside any window of a class the event carries a quantity of; the
     `written_output` mark refuses it inside one). A security the event only named carries that mark
     and stops nothing, whether or not its issuance exists. The `unwritten_balance` and
     `unwritten_output` marks are set only when the event is written, so its settlement still takes
     an output deleted since. Such a deletion keeps the output's security ID claimed for good and
     marks it `retired_output`, so no other record writes that security and is scaled as the event's
     output. Once C is unfrozen, the event is corrected with the shard covering that mark in place
     of the issuance; the deletion itself needs the shards covering both marks, and for a
     conversion's or reissuance's output the shard covering the event's `unwritten_output` mark for
     it. Such an output that a record consumed keeps its issuance while that record stays; deleted
     with the record, the output is retired the same way;
   - an event whose settlement would exceed the synchronizer's request size (10 MB by default). It
     reads every source's and output's issuance and, for each dated on or after Ds, up to three ID
     shards, so in a large book it can be over ten times the size of the event itself: about 2.5 KB
     for each source of a consolidation, or some 4,000 sources. Writing, editing or deleting an
     event reads its sources and outputs too, so one of several thousand meets the same limit
     outside a window: raise the synchronizer's maximum request size for such a book.

   The register does not check that a lineage still sums after a correction. An ended source is not
   on the ledger to read, so it takes as written an edit of an event's quantity, of its balance's
   issuance or of a consumed lot's issuance, such as an event edited from partial to whole that
   keeps the balance it wrote. Settlement scales a lineage as it stands, so check it here too:
   replaying C's OCF records, each event the settlements take must have taken, with its written
   balance, exactly its source's quantity when it ran. If one has not, withdraw the split and
   unfreeze C, correct the book, then record the split again.

   A settlement hold settled out of date order could exceed what its origin issuance has outstanding
   with C's splits applied in date order (rule 7). That needs the case just above, a later-dated
   split recorded first with a ratio that floors, so the same abort refuses it first; a rule 7 check
   backs it up. That outstanding total may exceed a Decimal (an ended 9e27-share origin under 2:1)
   although every record fits; the check then takes the largest Decimal as a lower bound, carried
   through any later split, so a hold that fits is not refused for the total's size, and one above
   the bound is refused rather than allowed on an unknown total. Hold records are never restated,
   and cancelling a hold (`CapTable_CancelHolds`) keeps its record, which still settles for S
   (`SplitUnitsHold`), so cancelling and placing the hold again does not help, open or closed:
   withdraw S and record it dated on or after that split, or rebuild the book in date order.

   Refuse S, too, when a settlement hold dated before Ds was drawn by a transfer dated on or after
   Ds. The register settles that transfer, but readers take the hold as void from Ds, not as ended
   by the transfer that settled its trade, as the profile requires. The register cannot see which
   transfer drew a closed hold, so this check is the SDK's. Hold records are never restated:
   withdraw S and unfreeze C, then rebuild the book in date order with the trade's hold placed after
   the split.

   If one is found, `UpdateWithdrawSplit C` removes the split, its record and its window (the class
   stays frozen), which works only until a settlement has run. After that the class stays frozen
   until the owner decides: the completeness check takes no exceptions.

   A withdrawal cannot find the records that name S, so while S can still be withdrawn the register
   refuses a reissuance, of any class, written or edited to name it (`split_transaction_id`): name S
   once C is unfrozen or a settlement has run. The write gives C's epoch to show that.

3. Settle in this order, oldest record first within each step:
   1. lineage roots: `SplitUnitsIssuance` for each primary issuance of C dated on or after Ds,
      `SplitStated` unless its figures were pre-split, and for each output of an event of another
      class (`written_by` names that event, with the `seq` of its first source's state when it ran,
      from which the register rederives a derived ID). The register refuses a root without
      `written_by` that an event among the inputs wrote, a balance only when the shard covering the
      event's `unwritten_balance` mark is given too; a conversion or reissuance that only named the
      security is passed over when the shard covering its `unwritten_output` mark for it is given.
      With `written_by`, give the first shard whenever the event names a balance, and the second for
      each resulting security of a conversion or reissuance;
   2. events: `SplitUnitsEvent` in creation order, so each output is settled before it is used as an
      origin. An event dated before Ds stays as written; give it when it has an output in C dated on
      or after Ds, which is scaled. A whole event may name a balance security it did not write; the
      register marked it when written (`unwritten_balance`, keyed by the event's type and object
      ID), its settlement leaves that security out, and an existing one settles on its own as a
      root. A conversion or reissuance may also name a result it did not write: another instrument's
      security, which no split of C reaches, or a stock lot that another event wrote, which settles
      with that event. The register marked it (`unwritten_output`, keyed by the event's type and
      object ID and the security ID): leave it out of the outputs, whatever issuance holds that ID
      now. OCF also lets a conversion or reissuance repeat a resulting security: it is one output,
      listed once, at its first place. A written balance named as a result too, a transfer's
      included, is listed once, as the balance. Give the shard covering the `unwritten_balance` mark
      of every event that names a balance, and the `unwritten_output` mark of each resulting
      security of a conversion or reissuance;
   3. closed settlement holds: `SplitUnitsHold`;
   4. live states: `SplitUnitsState`, which settles their open holds dated on or after Ds with them
      and leaves one dated before Ds void. It names the split the state is missing: the latest
      recorded (`recorded` on the epoch) of C's splits dated on or before its `last_event_date`. A
      state on vesting terms scales the shares accelerated since its snapshot as one total, as for a
      lot that never moved, while each acceleration record floors on its own, so several can sum up
      to 10^-10 each below it, as they can below what a lot on tranches vests. The TA's next
      snapshot counts the state's total; the register refuses one below it.

   An issuance settled as stated, or as scaled at an offset other than 0 under a ratio that is not a
   whole number, needs its lot's fate among the inputs, whether a root or an event's output: its
   active state, or the record that consumed it. If that record is a consolidation or reissuance
   dated before Ds, give each resulting security's issuance too, or the shard covering its retired
   output mark or, for one the event only named, its unwritten output mark. Without one the
   settlement aborts, since an event dated before Ds and left out would let the lot's shares double
   unseen. A state or record the window already settled serves as well.

   The offsets these take are the ones the register marked when it scaled the origin issuance
   (`split_offset`; 0 for an origin dated before Ds or stated). Offsets are kept modulo S's ratio
   denominator, since a piece's scaled quantity reads its offset only modulo it: the register marks
   the reduced offset and reduces a given one before checking it, so the sum of the pieces before an
   output is never formed and may exceed a Decimal. The first settlement replaces the epoch; once it
   commits, the others only read it and can run in parallel.

4. Run the completeness check, then send `UpdateUnfreezeClass C`.

### Completeness check

C is frozen from S's record to the unfreeze, so the records to settle are a closed set. The register
settles each at most once, by its own arithmetic and at the offset its origin was marked with, and
refuses a root without `written_by` that an event among the settlement's inputs wrote (a balance
only with the shard covering the event's mark). It cannot list records or see an event left out of
the inputs, so whether every record was settled, and settled through the right route, is the SDK's
check, not the register's. Refuse to unfreeze unless all four lists are empty:

- **Unsettled records.** The OCF records of C created before S's record and dated on or after Ds
  that are:
  - a `TX_STOCK_ISSUANCE` of C;
  - a `TX_STOCK_TRANSFER`, `TX_STOCK_CANCELLATION`, `TX_STOCK_REPURCHASE`, `TX_STOCK_CONVERSION`,
    `TX_STOCK_REISSUANCE`, `TX_STOCK_CONSOLIDATION` or `TX_VESTING_ACCELERATION` whose source
    security's origin issuance is in C;
  - a `TX_STOCK_HOLD` of type `REGISTER_SETTLEMENT` whose security's origin issuance is in C;

  and whose split claim, `encodeFields [object_type, object_id, split_id]`, is in neither the
  `split_scaled` nor the `split_stated` namespace: its claim hash (`test-vectors/v35.json`,
  `claim_hashes`) is in no active `OcfIdShard` of the cap table. None is written or corrected
  earlier in S's own write: the freeze refuses to follow one in its update.

- **Outputs settled off their event.** The issuances of C dated on or after Ds that a stock event
  whose source's origin issuance is in C wrote (a resulting or balance security, not a balance it
  only named), whatever the event's date, and that are not claimed through that event. Through the
  event means in its lineage's namespace. In a stated lineage a claim through the event and one as a
  stated root are the same claim, so either passes. In a scaled lineage, which every event dated
  before Ds is in, never as a stated root: it is `split_scaled` with a `split_offset` mark at the
  output's offset in the event's partition. That offset is the source's offset plus the legs of C
  before it for a transfer's, a reissuance's or a one-source consolidation's legs (a reissuance's
  legs in another class or instrument count for nothing), 0 for legs that stand on their own, and
  the source's offset plus the quantity taken for a balance: for a transfer's, its legs' current
  total, since a transfer dated before an earlier split keeps its quantity in the old units while
  that split scaled its legs. Every sum is taken modulo S's ratio denominator, as the register marks
  it.

- **Unrestated valuations.** The `VALUATION` records of C with `effective_date` on or after Ds that
  existed before S's record, listed by object ID whenever their current contract was created (an
  edit in the window creates it again). As for issuance roots, the writer declares each one's
  pre-window price stated (already per post-split share, as a valuation written after a split it did
  not yet see recorded may be) or pre-split: a contract's creation time does not show which shares
  its price quotes. List each one that is undeclared, stated with a current price per share that is
  not its pre-window price, or pre-split with a current price that is not its pre-window price
  divided by S's ratio as the register divides prices (`dividedPrice`, half-even). No settlement
  converts a price, so restate a pre-split one by hand: `RestateEdit` with the divided price, or
  `RestateDelete`. The SDK reads the pre-window version from the record's history. A valuation first
  written after S's record is in the units its writer chose.

- **Stale states.** The active `StockSecurity` contracts of C whose `split_epoch` is less than the
  number of C's splits dated on or before their `last_event_date`.

The register fails closed without the check only for states: a state left stale aborts at its next
event that carries a quantity or is a hold's. A record left unsettled or settled off its event is
not caught on the ledger and stays in the wrong units.

## Install and use the package

```bash
npm install @fairmint/open-captable-protocol-daml-js
```

The browser-safe root entry point exports the generated `Fairmint.OpenCapTable` and
`Fairmint.OpenCapTableApi` namespaces, the bundled DAML standard-library types, and the entry-point
IDs:

```ts
import { Fairmint, OCP_INTERFACES, OCP_TEMPLATES } from '@fairmint/open-captable-protocol-daml-js';

OCP_TEMPLATES.capTable; // also ocpFactory, issuerAuthorization, stockSecurity, stockClassEpoch, ocfIdShard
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
LocalNet and reports each object that the OCF schema, the SDK or the contracts refuse, by rule. It
only reads the database, behind the `development-data` and `production-data` environments, and needs
an `sdk_ref` until an SDK with v36 support is published. The report holds rules, counts and aliases
of one run, and says how much of the database it covers: a run that did not finish every portal is
`INCOMPLETE`, also when it was cut off, and one that found no object is `EMPTY`. The replay reads
the view `latest_ocf_objects`, which leaves out portals and objects whose on-chain sync is off; the
report counts those if the database role may also read `ocf_objects` and `portal`. The log names
real portals and objects and is uploaded only encrypted. To replay against v34, give the workflow
the head of `claude/replay-ocf-database-v34` as its `target_sha`.

`npm run replay-ocf:localnet -- --books <directory>` replays JSON files instead, one array of OCF
objects per book. After `npm run codegen`, and with `@open-captable-protocol/canton` installed
(`npm install --no-save --legacy-peer-deps <SDK tarball>`), it needs no database and no LocalNet:

```bash
dpm sandbox -c scripts/localnet-replay/sandbox.conf --json-api-port 3975
FAIRMINT_TEST_USER_ID=participant_admin npm run replay-ocf:localnet -- --books <directory>
```

The cross-participant traffic scripts did not come back with v36; the last versions are in git
history, before `0a15f5c`.

See
[Development and Testing](https://github.com/Fairmint/open-captable-protocol-daml/wiki/Development-and-Testing)
for the generated-file boundary and specialized checks.
