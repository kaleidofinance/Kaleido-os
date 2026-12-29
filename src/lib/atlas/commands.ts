import { ethers } from "ethers";
import { MAX_BUILDER_FEE_BPS } from "./config";
import { SCALE, address, bool, counted, fixed, int, toMantissa, uint } from "./bytes";

/**
 * Each ATLAS command twice over: as the bytes the server decodes and as the
 * EIP-712 struct the wallet signs. The server rebuilds the second from the first,
 * so both come out of one function here and cannot drift apart.
 *
 * Layouts: docs.atlas.layerzero.network/api/authentication (Action encoding)
 * Type strings: docs.atlas.layerzero.network/api/trading (Typed type strings)
 * atlas.test.ts checks every form below against the published strings.
 */

type Fields = ethers.TypedDataField[];
export type Types = Record<string, Fields>;

export interface EncodedCommand {
  /** Struct name without its variants, e.g. `PlaceOrder`. */
  name: string;
  selector: string;
  /** The options this value holds, which name its structs: `["Perp","Limit","Cross"]`. */
  variants: string[];
  types: Types;
  value: Record<string, unknown>;
  /** The fields after the selector, hex without 0x. */
  body: string;
  /** The account the command names. */
  account: string;
}

export interface Market {
  kind: "spot" | "perp";
  id: number;
}

/** The numeric `marketId` from `atlas.getSymbols` (kind above bit 32) as a market. */
export function marketFromId(marketId: number): Market {
  const kind = Math.floor(marketId / 2 ** 32);
  if (!Number.isSafeInteger(marketId) || marketId < 0 || kind > 1)
    throw new Error(`Unknown market id ${marketId}.`);
  return { kind: kind === 1 ? "perp" : "spot", id: marketId % 2 ** 32 };
}

export type OrderTarget = { orderId: string } | { clientOrderId: string };
export interface BuilderFee {
  appBuilderId: string;
  builderFeeBps: string;
}
export interface Statement {
  label: string;
  value: string;
}

/** A fresh 16-byte client order id. */
export const newClientOrderId = (): string => ethers.hexlify(ethers.randomBytes(16));

const f = (type: string, name: string) => ({ type, name });

function marketPart(m: Market) {
  const v = m.kind === "perp" ? "Perp" : "Spot";
  return {
    variant: v,
    type: `MarketId_${v}`,
    types: { [`MarketId_${v}`]: [f("bool", v), f("uint32", "value")] } as Types,
    value: { [v]: true, value: m.id },
    bytes: uint(m.kind === "perp" ? 1 : 0, 1) + uint(m.id, 4),
  };
}

function targetPart(t: OrderTarget) {
  const byOrder = "orderId" in t;
  const v = byOrder ? "OrderId" : "ClientOrderId";
  if (byOrder && !/^\d+$/.test(t.orderId))
    throw new Error("Use the order's bare sequence number.");
  return {
    variant: v,
    type: `OrderTarget_${v}`,
    types: {
      [`OrderTarget_${v}`]: [f("bool", v), f(byOrder ? "uint64" : "bytes16", "value")],
    } as Types,
    value: { [v]: true, value: byOrder ? BigInt(t.orderId) : t.clientOrderId },
    bytes: byOrder ? "00" + uint(BigInt(t.orderId), 8) : "01" + fixed(t.clientOrderId, 16),
  };
}

function positive(value: string, scale: number, what: string): bigint {
  const n = toMantissa(value, scale);
  if (n <= BigInt(0)) throw new Error(`The ${what} must be more than zero.`);
  return n;
}

function feeMantissa(bps: string, kind: Market["kind"]): bigint {
  const n = toMantissa(bps, SCALE.feeBps);
  if (n < BigInt(0) || n > toMantissa(MAX_BUILDER_FEE_BPS[kind], SCALE.feeBps))
    throw new Error(`A ${kind} builder fee must be 0 to ${MAX_BUILDER_FEE_BPS[kind]} bps.`);
  return n;
}

export interface PlaceOrder {
  account: string;
  market: Market;
  clientOrderId: string;
  side: "buy" | "sell";
  quantity: string;
  order: { type: "limit"; price: string; postOnly: boolean } | { type: "market" };
  timeInForce: "ioc" | "gtc" | "fok";
  margin: { mode: "cross" } | { mode: "isolated"; openingMargin?: string };
  reduceOnly: boolean;
  builderFee?: BuilderFee;
}

export function placeOrder(o: PlaceOrder): EncodedCommand {
  const market = marketPart(o.market);
  const limit = o.order.type === "limit" ? o.order : null;
  const isolated = o.margin.mode === "isolated" ? o.margin : null;
  if (o.market.kind === "spot" && (isolated || o.reduceOnly))
    throw new Error("Spot orders are cross margin and cannot be reduce-only.");
  if (limit?.postOnly && o.timeInForce !== "gtc")
    throw new Error("A post-only order must be good-till-cancelled.");
  if (o.reduceOnly && (o.timeInForce === "fok" || isolated?.openingMargin !== undefined))
    throw new Error("A reduce-only order cannot be fill-or-kill or set an opening margin.");

  const quantity = positive(o.quantity, SCALE.quantity, "quantity");
  const price = limit ? positive(limit.price, SCALE.price, "price") : BigInt(0);
  const hasMargin = isolated?.openingMargin !== undefined;
  const margin = hasMargin
    ? positive(isolated!.openingMargin!, SCALE.amount, "opening margin")
    : BigInt(0);
  const fee = o.builderFee ? feeMantissa(o.builderFee.builderFeeBps, o.market.kind) : BigInt(0);
  if (o.builderFee && address(o.builderFee.appBuilderId) === "0".repeat(40))
    throw new Error("A builder fee needs a Builder ID.");

  const kindV = limit ? "Limit" : "Market";
  const marginV = isolated ? "Isolated" : "Cross";
  const variants = [market.variant, kindV, marginV];
  const side = o.side === "buy" ? 0 : 1;
  const tif = { ioc: 0, gtc: 1, fok: 2 }[o.timeInForce];

  return {
    name: "PlaceOrder",
    selector: "0x61cd",
    variants,
    account: o.account,
    types: {
      ...market.types,
      [`OrderKind_${kindV}`]: limit
        ? [f("bool", "Limit"), f("int64", "price"), f("bool", "postOnly")]
        : [f("bool", "Market")],
      [`OrderMarginMode_${marginV}`]: isolated
        ? [f("bool", "Isolated"), f("bool", "hasOpeningMargin"), f("int128", "openingMargin")]
        : [f("bool", "Cross")],
      BuilderFee: [f("address", "appBuilderId"), f("int64", "builderFeeBps")],
      [`PlaceOrder_${variants.join("_")}`]: [
        f("address", "account"),
        f(market.type, "marketId"),
        f("bytes16", "clientOrderId"),
        f("uint8", "side"),
        f("int64", "quantity"),
        f(`OrderKind_${kindV}`, "kind"),
        f("uint8", "timeInForce"),
        f(`OrderMarginMode_${marginV}`, "marginMode"),
        f("bool", "reduceOnly"),
        f("bool", "hasBuilderFee"),
        f("BuilderFee", "builderFee"),
      ],
    },
    value: {
      account: o.account,
      marketId: market.value,
      clientOrderId: o.clientOrderId,
      side,
      quantity,
      kind: limit ? { Limit: true, price, postOnly: limit.postOnly } : { Market: true },
      timeInForce: tif,
      marginMode: isolated
        ? { Isolated: true, hasOpeningMargin: hasMargin, openingMargin: margin }
        : { Cross: true },
      reduceOnly: o.reduceOnly,
      hasBuilderFee: !!o.builderFee,
      builderFee: {
        appBuilderId: o.builderFee?.appBuilderId ?? ethers.ZeroAddress,
        builderFeeBps: fee,
      },
    },
    body:
      address(o.account) +
      market.bytes +
      fixed(o.clientOrderId, 16) +
      uint(side, 1) +
      int(quantity, 8) +
      (limit ? "00" + int(price, 8) + bool(limit.postOnly) : "01") +
      uint(tif, 1) +
      (isolated ? "01" + (hasMargin ? "01" + int(margin, 16) : "00") : "00") +
      bool(o.reduceOnly) +
      (o.builderFee ? "01" + address(o.builderFee.appBuilderId) + int(fee, 8) : "00"),
  };
}

export function cancelOrder(o: {
  account: string;
  clientOrderId: string;
  market: Market;
  target: OrderTarget;
}): EncodedCommand {
  const market = marketPart(o.market);
  const target = targetPart(o.target);
  const variants = [market.variant, target.variant];
  return {
    name: "CancelOrder",
    selector: "0x655f",
    variants,
    account: o.account,
    types: {
      ...market.types,
      ...target.types,
      [`CancelOrder_${variants.join("_")}`]: [
        f("address", "account"),
        f("bytes16", "clientOrderId"),
        f(market.type, "marketId"),
        f(target.type, "target"),
      ],
    },
    value: {
      account: o.account,
      clientOrderId: o.clientOrderId,
      marketId: market.value,
      target: target.value,
    },
    body: address(o.account) + fixed(o.clientOrderId, 16) + market.bytes + target.bytes,
  };
}

export function replaceOrder(o: {
  account: string;
  market: Market;
  target: OrderTarget;
  clientOrderId: string;
  quantity: string;
  price: string;
  postOnly: boolean;
  reduceOnly: boolean;
}): EncodedCommand {
  const market = marketPart(o.market);
  const target = targetPart(o.target);
  const variants = [market.variant, target.variant];
  const quantity = positive(o.quantity, SCALE.quantity, "quantity");
  const price = positive(o.price, SCALE.price, "price");
  return {
    name: "ReplaceOrder",
    selector: "0x2b8f",
    variants,
    account: o.account,
    types: {
      ...market.types,
      ...target.types,
      [`ReplaceOrder_${variants.join("_")}`]: [
        f("address", "account"),
        f(market.type, "marketId"),
        f(target.type, "target"),
        f("bytes16", "clientOrderId"),
        f("int64", "quantity"),
        f("int64", "price"),
        f("bool", "postOnly"),
        f("bool", "reduceOnly"),
      ],
    },
    value: {
      account: o.account,
      marketId: market.value,
      target: target.value,
      clientOrderId: o.clientOrderId,
      quantity,
      price,
      postOnly: o.postOnly,
      reduceOnly: o.reduceOnly,
    },
    body:
      address(o.account) +
      market.bytes +
      target.bytes +
      fixed(o.clientOrderId, 16) +
      int(quantity, 8) +
      int(price, 8) +
      bool(o.postOnly) +
      bool(o.reduceOnly),
  };
}

export function cancelAllOrders(o: {
  account: string;
  clientOrderId: string;
  market: Market;
}): EncodedCommand {
  const market = marketPart(o.market);
  return {
    name: "CancelAllOrders",
    selector: "0xceb1",
    variants: [market.variant],
    account: o.account,
    types: {
      ...market.types,
      [`CancelAllOrders_${market.variant}`]: [
        f("address", "account"),
        f("bytes16", "clientOrderId"),
        f(market.type, "marketId"),
      ],
    },
    value: { account: o.account, clientOrderId: o.clientOrderId, marketId: market.value },
    body: address(o.account) + fixed(o.clientOrderId, 16) + market.bytes,
  };
}

export function moveIsolatedMargin(o: {
  account: string;
  market: Market;
  direction: "add" | "remove";
  amount: string;
}): EncodedCommand {
  const market = marketPart(o.market);
  const amount = positive(o.amount, SCALE.amount, "amount");
  const direction = o.direction === "add" ? 0 : 1;
  return {
    name: "MoveIsolatedMargin",
    selector: "0x168e",
    variants: [market.variant],
    account: o.account,
    types: {
      ...market.types,
      [`MoveIsolatedMargin_${market.variant}`]: [
        f("address", "account"),
        f(market.type, "marketId"),
        f("uint8", "direction"),
        f("int128", "amount"),
      ],
    },
    value: { account: o.account, marketId: market.value, direction, amount },
    body: address(o.account) + market.bytes + uint(direction, 1) + int(amount, 16),
  };
}

/** Moves funds to any ATLAS account. The memo is 64 bytes, or none. */
export function transfer(o: {
  account: string;
  toAccount: string;
  asset: number;
  amount: string;
  memo?: string;
}): EncodedCommand {
  const amount = positive(o.amount, SCALE.amount, "amount");
  const memo = o.memo ?? "0x" + "00".repeat(64);
  return {
    name: "Transfer",
    selector: "0x6e61",
    variants: [],
    account: o.account,
    types: {
      Transfer: [
        f("address", "account"),
        f("address", "toAccount"),
        f("uint32", "asset"),
        f("int128", "amount"),
        f("bytes", "memo"),
      ],
    },
    value: { account: o.account, toAccount: o.toAccount, asset: o.asset, amount, memo },
    body:
      address(o.account) +
      address(o.toAccount) +
      uint(o.asset, 4) +
      int(amount, 16) +
      fixed(memo, 64),
  };
}

/** Withdraws to an EVM address on another Zero zone. Cannot be reversed. */
export function withdraw(o: {
  account: string;
  asset: number;
  amount: string;
  destinationZone: number;
  receiver: string;
  memo?: string;
}): EncodedCommand {
  const amount = positive(o.amount, SCALE.amount, "amount");
  const receiver = "0x" + address(o.receiver).padStart(64, "0");
  if (BigInt(receiver) === BigInt(0)) throw new Error("The receiver is the zero address.");
  const memo = o.memo ?? "0x";
  if ((memo.length - 2) / 2 > 255) throw new Error("A withdrawal memo is at most 255 bytes.");
  return {
    name: "Withdraw",
    selector: "0xb21d",
    variants: [],
    account: o.account,
    types: {
      Withdraw: [
        f("address", "account"),
        f("uint32", "asset"),
        f("int128", "amount"),
        f("uint32", "destinationZone"),
        f("bytes32", "receiver"),
        f("bytes", "memo"),
      ],
    },
    value: {
      account: o.account,
      asset: o.asset,
      amount,
      destinationZone: o.destinationZone,
      receiver,
      memo,
    },
    body:
      address(o.account) +
      uint(o.asset, 4) +
      int(amount, 16) +
      uint(o.destinationZone, 4) +
      fixed(receiver, 32) +
      counted(memo),
  };
}

export const STATEMENT_TYPE: Fields = [f("string", "label"), f("string", "value")];

/**
 * The 32 bytes a bind carries for its statements. Labels and values hash as UTF-8
 * text, including the Builder line: its 0x-address is text here, not hex.
 */
export function statementsHash(statements: Statement[]): string {
  return ethers.keccak256(
    ethers.concat(
      statements.map((s) =>
        ethers.TypedDataEncoder.hashStruct("Statement", { Statement: STATEMENT_TYPE }, s),
      ),
    ),
  );
}

export const KEY_SCOPE = { reduceOnly: 2, full: 3 } as const;

/**
 * Lets a key act for the account, within a scope and fee caps. Binding the user's
 * own wallet address is what lets that wallet sign its own orders.
 */
export function bindInstructionKey(o: {
  account: string;
  instructionKey: string;
  scope: keyof typeof KEY_SCOPE;
  builderFeeCapBps: { perp: string; spot: string };
  statements: Statement[];
  /** Only for a key that is already bound, which must keep the mode it has. */
  nonceMode?: "gapless" | "increasing";
}): EncodedCommand {
  const scope = KEY_SCOPE[o.scope];
  const perpBps = feeMantissa(o.builderFeeCapBps.perp, "perp");
  const spotBps = feeMantissa(o.builderFeeCapBps.spot, "spot");
  // Gapless by default: a person signing, one order at a time.
  const nonceMode = o.nonceMode === "increasing" ? 1 : 0;
  return {
    name: "SetInstructionKey",
    selector: "0xef2b",
    variants: ["Bind"],
    account: o.account,
    types: {
      BuilderFeeCap: [f("int64", "perpBps"), f("int64", "spotBps")],
      Statement: STATEMENT_TYPE,
      KeyChange_Bind: [
        f("bool", "Bind"),
        f("uint8", "scope"),
        f("BuilderFeeCap", "builderFeeCap"),
        f("uint8", "nonceMode"),
        f("Statement[]", "statements"),
      ],
      SetInstructionKey_Bind: [
        f("address", "account"),
        f("address", "instructionKey"),
        f("KeyChange_Bind", "change"),
      ],
    },
    value: {
      account: o.account,
      instructionKey: o.instructionKey,
      change: {
        Bind: true,
        scope,
        builderFeeCap: { perpBps, spotBps },
        nonceMode,
        statements: o.statements,
      },
    },
    body:
      address(o.account) +
      address(o.instructionKey) +
      "00" +
      uint(scope, 1) +
      int(perpBps, 8) +
      int(spotBps, 8) +
      uint(nonceMode, 1) +
      statementsHash(o.statements).slice(2),
  };
}

export function removeInstructionKey(o: {
  account: string;
  instructionKey: string;
}): EncodedCommand {
  return {
    name: "SetInstructionKey",
    selector: "0xef2b",
    variants: ["Remove"],
    account: o.account,
    types: {
      KeyChange_Remove: [f("bool", "Remove")],
      SetInstructionKey_Remove: [
        f("address", "account"),
        f("address", "instructionKey"),
        f("KeyChange_Remove", "change"),
      ],
    },
    value: {
      account: o.account,
      instructionKey: o.instructionKey,
      change: { Remove: true },
    },
    body: address(o.account) + address(o.instructionKey) + "01",
  };
}
