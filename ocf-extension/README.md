# Fairmint OCF extension: the `ocf.stock-hold` profile

OpenCapTable-v36 records holds as the coalition profile `ocf.stock-hold` 1.0.0 (draft, per
OCIP-0001), never as OCF transactions. An export is a strict OCF package plus one profile file:

- the manifest declares `"profiles": [{ "id": "ocf.stock-hold", "version": "1.0.0" }]` and lists
  `profiles/ocf.stock-hold/stock-holds.json` in `profile_files`;
- that file holds `stock_holds[]` (`TX_STOCK_HOLD`) and `stock_hold_cancellations[]`
  (`TX_STOCK_HOLD_CANCELLATION`);
- the Transactions file never contains a hold, so a reader that ignores the profile computes the
  same cap table.

The schemas are pinned to OCF
[`6d8c932`](https://github.com/Open-Cap-Table-Coalition/Open-Cap-Format-OCF/tree/6d8c93227de64fc014fe0a215af208f4a5432542/schema)
and amend none of OCF's.

| File                                                                       | What it is                                                                            |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `schema/files/StockHoldProfileFile.schema.json`                            | The profile file: exactly `stock_holds` and `stock_hold_cancellations`                |
| `schema/primitives/objects/transactions/hold/Hold.schema.json`             | Abstract: `hold_type`, `reference`, `reason_text`, all required; no `object_type`     |
| `schema/primitives/objects/transactions/hold/HoldCancellation.schema.json` | Abstract: `hold_id`, `reason_text`; no quantity, because a hold ends whole            |
| `schema/enums/HoldType.schema.json`                                        | `REGISTER_SETTLEMENT`, `STOP_TRANSFER`                                                |
| `schema/objects/transactions/hold/StockHold.schema.json`                   | `TX_STOCK_HOLD`: `quantity` > 0 for `REGISTER_SETTLEMENT`, absent for `STOP_TRANSFER` |
| `schema/objects/transactions/hold/StockHoldCancellation.schema.json`       | `TX_STOCK_HOLD_CANCELLATION`                                                          |

Each record composes OCF's `Transaction` and `SecurityTransaction` with its hold primitive and takes
`id` and `comments` from OCF's `Object`. It cannot take `Object` whole, because `Object` pins
`object_type` to OCF's `ObjectType` enum.

Reading rules: a hold is placed only on an outstanding security and is open until a
`TX_STOCK_HOLD_CANCELLATION` names it (the shares did not move) or a terminal transaction consumes
its security (a settled trade ends this way, through its transfer). Holds do not carry to a
`balance_security_id`; a trade still pending is re-placed on the new security. While a stop is open,
no terminal transaction on the security is valid, and none may ever be dated inside a stop's window,
even one recorded after its lift; a cancellation applies before a terminal on the same day. A
`REGISTER_SETTLEMENT` hold counts for zero shares from the date of a later split of its class; it
stays open until cancelled or consumed. The records say "on hold", never "held shares", because OCF
uses "holds" for ownership. Only the register's hold choices (`CapTable_PlaceHolds`,
`CapTable_CancelHolds`, `CapTable_Settle`) write them, always under derived IDs.
