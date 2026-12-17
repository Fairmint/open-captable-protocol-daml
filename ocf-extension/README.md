# Fairmint OCF extension: the `ocf.stock-hold` profile

OpenCapTable-v36 records holds as the coalition profile `ocf.stock-hold` 1.1.0 (draft, per
OCIP-0001), never as OCF transactions. The register always writes `comments` empty. An export is a
strict OCF package plus one profile file:

- the manifest declares `"profiles": [{ "id": "ocf.stock-hold", "version": "1.1.0" }]` and lists
  `profiles/ocf.stock-hold/stock-holds.json` in `profile_files`;
- that file holds `stock_holds[]` (`TX_STOCK_HOLD`) and `stock_hold_cancellations[]`
  (`TX_STOCK_HOLD_CANCELLATION`);
- the Transactions file never contains a hold, so a reader that ignores the profile computes the
  same cap table.

The record schemas mirror the profile's 1.1.0 definitions field for field, in OCF's approved
patterns: an extension has no primitives of its own, so each record lists its own fields (its
`object_type` const, `id` and `comments` declared directly, `date` and `security_id` re-listed) and
composes only OCF's `Transaction` and `SecurityTransaction`; a `oneOf` on `hold_type` carries the
quantity rule. They amend none of OCF's schemas. Two deliberate differences, neither changing which
payloads are valid:

- `$ref`s to OCF are pinned to OCF
  [`6d8c932`](https://github.com/Open-Cap-Table-Coalition/Open-Cap-Format-OCF/tree/6d8c93227de64fc014fe0a215af208f4a5432542/schema),
  not OCF `main`;
- `PositiveQuantity` uses a pattern without lookahead. Upstream's `(?=` lookahead is outside JSON
  Schema's interoperable regex subset, and Go's RE2 rejects it. Ours accepts exactly the strings
  upstream's does: the OCF Numerics greater than zero.

| File                                                                 | What it is                                                                            |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `schema/files/StockHoldProfileFile.schema.json`                      | The profile file: exactly `stock_holds` and `stock_hold_cancellations`                |
| `schema/objects/transactions/hold/StockHold.schema.json`             | `TX_STOCK_HOLD`: `quantity` > 0 for `REGISTER_SETTLEMENT`, absent for `STOP_TRANSFER` |
| `schema/objects/transactions/hold/StockHoldCancellation.schema.json` | `TX_STOCK_HOLD_CANCELLATION`: `hold_id`; no quantity, because a hold ends whole       |
| `schema/enums/HoldType.schema.json`                                  | `REGISTER_SETTLEMENT`, `STOP_TRANSFER`                                                |

The register is stricter than the profile, which allows it: a settlement hold's `quantity` is at
most the security's vested shares.

Reading rules (from 1.1.0): a hold is placed only on a security outstanding on the hold's date and
is open until a `TX_STOCK_HOLD_CANCELLATION` names it (the shares did not move) or a terminal
transaction consumes its security (a settled trade ends this way, through its transfer). Holds do
not carry to a `balance_security_id`; a trade still pending is re-placed on the new security,
optionally naming the earlier hold in `previous_hold_id`. The register never re-places a hold, so it
never writes that link. While a stop is open, no terminal transaction on the security is valid. A
terminal transaction closes only holds dated on or before it, so none may be dated before a hold or
hold cancellation on its security, even one recorded later; holds and their cancellations apply
before a terminal on the same day. The register also never dates a hold or hold cancellation before
an earlier one on its security, and checks each hold against its security's `TX_STOCK_ISSUANCE`:
dated on or after it, and for a settlement hold at most its quantity in the units of the class's
splits since. Hold records are never corrected by the writer, so once a security has hold history a
later correction changes what these rules read only in a direction that keeps every hold valid: its
issuance's date never moves later, and once it has had a settlement hold (a stop carries no
quantity) its issuance's quantity may grow but not shrink, its class stays, and its date moves
earlier only within its class's split epoch. Such an issuance is never deleted from the history;
that does not stop business with its shares, which new records transfer, cancel, repurchase or
convert as usual once the hold is cancelled or drawn. A split may take any date OCF allows. Records
of its class written before it and dated on or after it are restated in post-split units under the
same IDs. The register restates the stock records and holds by its own arithmetic, the transfers,
issuances and balances of draws included. Totals are kept, per-share prices (issuance share price,
repurchase price) are divided, and a balance absorbs the floor remainder. The writer restates
valuations that quoted pre-split prices, and the records the register refuses to settle, by hand
(README, "Holds and splits"). An issuance dated on or after the split that already stated post-split
shares is left as written, with everything derived from it. A settlement hold dated before the split
is left as written and is void. The register does not yet write the re-placement that follows such a
void hold (with `previous_hold_id`); the desk places a new hold. A `REGISTER_SETTLEMENT` hold is
void from the date of a later split of its class: readers treat it as ended, not as an open hold of
zero shares. The register keeps a void hold on its security, still blocking terminals there, until
the TA cancels it. The register has no as-of view: once a later split's date has come it may treat a
hold as void, so a read as of a date before that split can show the hold open, in pre-split units,
where the register's current state has it void. The records say "on hold", never "held shares",
because OCF uses "holds" for ownership. Only the register's hold choices (`CapTable_PlaceHolds`,
`CapTable_CancelHolds`, `CapTable_Settle`) write them, always under derived IDs.
