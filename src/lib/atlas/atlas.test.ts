/**
 * Run: npm run test:atlas
 *
 * The expected values are ATLAS's own worked examples and type strings, copied from
 * docs.atlas.layerzero.network. If one fails, our encoding is wrong: fix the code,
 * not the expectation.
 */
import { ethers } from "ethers";
import { atlasAllows } from "./access";
import { toMantissa, vlq } from "./bytes";
import { AtlasError, atlasClient } from "./client";
import {
  bindInstructionKey,
  cancelAllOrders,
  cancelOrder,
  marketFromId,
  moveIsolatedMargin,
  placeOrder,
  removeInstructionKey,
  replaceOrder,
  statementsHash,
  transfer,
  withdraw,
  type EncodedCommand,
  type Market,
  type PlaceOrder,
} from "./commands";
import {
  ATLAS_MAINNET,
  KALEIDO_BUILDER_ACCOUNT_ID,
  KALEIDO_BUILDER_ID,
} from "./config";
import {
  atlasDomain,
  atlasSignature,
  buildAdvanced,
  buildReadPermit,
  buildSignIn,
  buildTermsAcceptance,
  buildTransaction,
  signAtlas,
} from "./signing";
import { cancelTpSl, createTpSl, updateTpSl } from "./tpsl";
import { PUBLISHED_ADVANCED, PUBLISHED_TYPE_STRINGS } from "./typeStrings.fixture";

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, detail: unknown = "") => {
  if (cond) pass++;
  else fail++;
  console.log(`  ${cond ? "ok  " : "FAIL"} ${name}${cond ? "" : ` ${detail}`}`);
};
const eq = (name: string, got: unknown, want: unknown) =>
  check(name, got === want, `\n    got  ${got}\n    want ${want}`);
const throws = (name: string, fn: () => unknown) => {
  try {
    check(name, false, `returned ${String(fn())}`);
  } catch {
    check(name, true);
  }
};

/* Public test keys from the ATLAS docs. Never fund them. */
const DOCS_KEY = new ethers.Wallet(
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
);
const TERMS_KEY = new ethers.Wallet("0x" + "07".repeat(32));
const ME = DOCS_KEY.address;
const ID = ATLAS_MAINNET.chainId;
const CID = "0x5f1c9a7e3b2d4c6e8a0b1d3f5e7c9a2b";
const PERP: Market = { kind: "perp", id: 1 };
const SPOT: Market = { kind: "spot", id: 1 };

const tx = (command: EncodedCommand, domainChainId = ID) =>
  buildTransaction({
    atlasChainId: ID,
    domainChainId,
    signer: ME,
    nonce: { value: 1, expiresAt: 1800000000 },
    command,
  });
const encodeType = (command: EncodedCommand) =>
  ethers.TypedDataEncoder.from(tx(command).typed.types).encodeType("AtlasTransaction");
const order = (o: Partial<PlaceOrder> = {}) =>
  placeOrder({
    account: ME,
    market: PERP,
    clientOrderId: CID,
    side: "buy",
    quantity: "1",
    order: { type: "limit", price: "70300", postOnly: false },
    timeInForce: "gtc",
    margin: { mode: "cross" },
    reduceOnly: false,
    ...o,
  });

async function goldens() {
  console.log("\nWorked examples from the docs");
  eq(
    "transaction domain separator",
    ethers.TypedDataEncoder.hashDomain(atlasDomain("transaction", ID)),
    "0xe0e97202f14bcda4ed7c24f5dded18d85650617ac46c68ce41061bd185143a47",
  );
  eq(
    "message domain separator",
    ethers.TypedDataEncoder.hashDomain(atlasDomain("message", ID)),
    "0x61127394f706a3eb01b1c79f18d9ae294317a81ef5fde3c10001ac64fae4c2f9",
  );

  const t = await signAtlas(
    DOCS_KEY,
    tx(
      transfer({
        account: ME,
        toAccount: "0x71d4b8e2a5c9f3b6d0e7a1c4f8b2d5e9a3c6f0b4",
        asset: 1,
        amount: "50",
        memo: ethers.zeroPadBytes(ethers.hexlify(ethers.toUtf8Bytes("ord-42")), 64),
      }),
    ),
  );
  eq(
    "transfer: signing hash",
    t.digest,
    "0x9536c8683d4a1e4ca1151d102100693d06697915acf9e6aae652bc0bdba6d62e",
  );
  eq(
    "transfer: every byte",
    t.raw,
    "0x0011000080ebf39fd6e51aad88f6f4ce6ab8827279cfffb92266f39fd6e51aad88f6f4ce6ab8827279cfffb92266000000000000000001000000006b49d2006e61f39fd6e51aad88f6f4ce6ab8827279cfffb9226671d4b8e2a5c9f3b6d0e7a1c4f8b2d5e9a3c6f0b400000001000000000000000000002d79883d20006f72642d34320000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000080eb41c305a9f6ca3869eecc68651440647398ed38201aa7fdd0fc53430ff46ce2f7d71d165d747da37431fab5c900323c81b0aea1d3483c26f3fe3e1711bcc53f920b01",
  );

  const s = await signAtlas(
    DOCS_KEY,
    buildSignIn({
      kind: "SignIn",
      atlasChainId: ID,
      domainChainId: ID,
      account: ME,
      challenge: "0x9f2c4be1d07a5e3388c1f0a6b4d2e97c5a10f3b6e8d4c2a197b5e0f3d6a8c4e2",
    }),
  );
  eq(
    "sign-in: signing hash",
    s.digest,
    "0xa82a30f9a9343b5de18bfd233b064a4154ce0a09e395c35f7fe84c9971ea011f",
  );
  eq(
    "sign-in: signature",
    s.raw,
    "0xda874cf89da8a3974c66e85ecf50c04c72d54afc02d40d9a7e57fb839e57589e785ef670c809e64136c91e1a7b0a1971d44f47860cbc426db1e1ea9ca78387bf01",
  );

  const a = await signAtlas(
    TERMS_KEY,
    buildTermsAcceptance({
      atlasChainId: ID,
      domainChainId: ID,
      signer: TERMS_KEY.address,
      wallet: "0x" + "11".repeat(20),
      statements: [
        {
          label: "Atlas Terms of Use",
          value: `atlas-terms-of-use@2026-10-01 0x${"ab".repeat(32)}`,
        },
      ],
      expiresAt: 1700086400,
    }),
  );
  eq(
    "terms acceptance: signing hash",
    a.digest,
    "0x445b51dc3962138dda1be4d58d5fc2f73c90dffc7845c6e963b8f7d08b7eea2a",
  );
  eq(
    "terms acceptance: every byte",
    a.raw,
    "0x" +
      "00" + "11" + "000080eb" +
      "4a62316623ad457f02cdc5d997ded67a383ec569" +
      "ad67" +
      "1111111111111111111111111111111111111111" +
      "01" +
      "12" + "41746c6173205465726d73206f6620557365" +
      "60" + "61746c61732d7465726d732d6f662d75736540323032362d31302d303120" +
      "307861626162616261626162616261626162616261626162616261626162616261" +
      "626162616261626162616261626162616261626162616261626162616261626162" +
      "0000000065554280" + "00000000000080eb" + "41" +
      "f0fd2c923e9f9e866377ac9069049a5e90bb06ced01c4f5a4c8b2e88331f9b65" +
      "5ba8919fa697b4055dc26aa9d051ae7a42bba5973e260dc0bbb87a2e9ff06c3c" +
      "01",
  );
}

function typeStrings() {
  console.log("\nEvery command's published type string, perp and spot");
  const target = { orderId: "48213" };
  const byClient = { clientOrderId: CID };
  const isolated = { mode: "isolated" } as const;
  const market = { type: "market" } as const;
  const fee = { perp: "10", spot: "100" };
  const forms = (m: Market): EncodedCommand[] => [
    order({ market: m }),
    order({ market: m, order: market }),
    cancelOrder({ account: ME, clientOrderId: CID, market: m, target }),
    cancelOrder({ account: ME, clientOrderId: CID, market: m, target: byClient }),
    ...[target, byClient].map((t) =>
      replaceOrder({
        account: ME,
        market: m,
        target: t,
        clientOrderId: CID,
        quantity: "0.6",
        price: "70250",
        postOnly: false,
        reduceOnly: false,
      }),
    ),
    cancelAllOrders({ account: ME, clientOrderId: CID, market: m }),
  ];
  const mine = [
    ...forms(PERP),
    order({ margin: isolated }),
    order({ margin: isolated, order: market }),
    moveIsolatedMargin({ account: ME, market: PERP, direction: "add", amount: "5" }),
    transfer({ account: ME, toAccount: ME, asset: 1, amount: "1" }),
    withdraw({ account: ME, asset: 1, amount: "1", destinationZone: 33002, receiver: ME }),
    bindInstructionKey({
      account: ME,
      instructionKey: ME,
      scope: "full",
      builderFeeCapBps: fee,
      statements: [],
    }),
    removeInstructionKey({ account: ME, instructionKey: ME }),
  ].map(encodeType);
  for (const want of PUBLISHED_TYPE_STRINGS) {
    const name = /(\w+) command\)/.exec(want)![1];
    check(name, mine.includes(want), "no command of ours signs this string");
  }
  check(
    "and none of ours is unpublished",
    mine.length === PUBLISHED_TYPE_STRINGS.length &&
      mine.every((m) => PUBLISHED_TYPE_STRINGS.includes(m)),
    `${mine.length} vs ${PUBLISHED_TYPE_STRINGS.length}`,
  );
  /* encodeType sorts by name, so renaming Perp to Spot can move a definition. */
  const parts = (s: string) => (s.match(/\w+\([^)]*\)/g) ?? []).sort().join("");
  const spotWant = PUBLISHED_TYPE_STRINGS.filter((s) => /_Perp/.test(s)).map((s) =>
    parts(s.replace(/Perp/g, "Spot")),
  );
  check(
    "spot forms are the perp forms renamed",
    forms(SPOT).every((c) => spotWant.includes(parts(encodeType(c)))),
  );
}

/** Reads a command body back with the widths the docs give, so a slip in order or size shows. */
function layouts() {
  console.log("\nByte layouts");
  const me = ME.slice(2).toLowerCase();
  const cid = CID.slice(2);
  const builder = KALEIDO_BUILDER_ID.slice(2);
  const hex = (n: string, bytes: number) => BigInt(n).toString(16).padStart(bytes * 2, "0");
  eq(
    "limit order",
    order().body,
    me + "01" + "00000001" + cid + "00" + hex("100000000", 8) +
      "00" + hex("703000000000000", 8) + "00" + "01" + "00" + "00" + "00",
  );
  eq(
    "isolated order with margin and builder fee",
    order({
      quantity: "0.5",
      order: { type: "limit", price: "70100", postOnly: true },
      margin: { mode: "isolated", openingMargin: "2000" },
      builderFee: { appBuilderId: KALEIDO_BUILDER_ID, builderFeeBps: "2" },
    }).body,
    me + "01" + "00000001" + cid + "00" + hex("50000000", 8) +
      "00" + hex("701000000000000", 8) + "01" + "01" +
      "01" + "01" + hex("2000000000000000", 16) + "00" +
      "01" + builder + hex("200000000", 8),
  );
  eq(
    "market sell, reduce-only",
    order({ side: "sell", order: { type: "market" }, timeInForce: "ioc", reduceOnly: true }).body,
    me + "01" + "00000001" + cid + "01" + hex("100000000", 8) + "01" + "00" + "00" + "01" + "00",
  );
  eq(
    "cancel by order number",
    cancelOrder({ account: ME, clientOrderId: CID, market: SPOT, target: { orderId: "48213" } }).body,
    me + cid + "00" + "00000001" + "00" + hex("48213", 8),
  );
  eq(
    "replace by client id",
    replaceOrder({
      account: ME,
      market: PERP,
      target: { clientOrderId: CID },
      clientOrderId: CID,
      quantity: "0.6",
      price: "100.998046875",
      postOnly: true,
      reduceOnly: false,
    }).body,
    me + "01" + "00000001" + "01" + cid + cid + hex("60000000", 8) + hex("1009980468750", 8) + "01" + "00",
  );
  eq(
    "withdrawal pads the receiver and counts the memo",
    withdraw({ account: ME, asset: 1, amount: "1", destinationZone: 33002, receiver: ME, memo: "0xabcd" }).body,
    me + "00000001" + hex("1000000000000", 16) + hex("33002", 4) + "0".repeat(24) + me + "02" + "abcd",
  );
  const bind = bindInstructionKey({
    account: ME,
    instructionKey: ME,
    scope: "full",
    builderFeeCapBps: { perp: "10", spot: "100" },
    statements: [],
  }).body;
  eq(
    "bind",
    bind,
    me + me + "00" + "03" + hex("1000000000", 8) + hex("10000000000", 8) + "00" +
      ethers.keccak256("0x").slice(2),
  );
  eq("a bind's change is 51 bytes", (bind.length - 80) / 2, 51);

  const line = { label: "Builder", value: KALEIDO_BUILDER_ID };
  const leaf = ethers.keccak256(
    ethers.concat([ethers.id("Statement(string label,string value)"), ethers.id(line.label), ethers.id(line.value)]),
  );
  eq("the Builder line hashes as text", statementsHash([line]), ethers.keccak256(leaf));
}

function numbers() {
  console.log("\nNumbers");
  eq("exact decimals", toMantissa("100.998046875", 10), BigInt("1009980468750"));
  eq("trailing zeros past the scale are fine", toMantissa("1.500000000", 8), BigInt(150000000));
  throws("a digit past the scale is refused, not rounded", () => toMantissa("0.000000001", 8));
  for (const bad of ["", "1e5", ".5", "1,000", "0x10", " 1", "NaN"])
    throws(`"${bad}" is refused`, () => toMantissa(bad, 8));
  eq("count under 128", vlq(96), "60");
  eq("count of 128", vlq(128), "8100");
  eq("count of 255", vlq(255), "817f");
  throws("a quantity too big for the field", () => order({ quantity: "92233720368.54775808" }));
  throws("a zero quantity", () => order({ quantity: "0" }));
  const btc = marketFromId(4294967297);
  check("BTC perp's market id", btc.kind === "perp" && btc.id === 1, JSON.stringify(btc));
  const zro = marketFromId(1);
  check("ZRO spot's market id", zro.kind === "spot" && zro.id === 1, JSON.stringify(zro));
}

async function safety() {
  console.log("\nGuards");
  const builderFee = (builderFeeBps: string) => ({ appBuilderId: KALEIDO_BUILDER_ID, builderFeeBps });
  throws("a perp fee over 0.1%", () => order({ builderFee: builderFee("10.1") }));
  throws("a spot fee over 1%", () => order({ market: SPOT, builderFee: builderFee("101") }));
  throws("a reduce-only spot order", () => order({ market: SPOT, reduceOnly: true }));

  /* These are swapped only by mistake, and a swap sends fees nowhere. */
  eq("Builder ID", KALEIDO_BUILDER_ID, "0xb90cf397d3dec519557b20f2a5d303c619d55592");
  eq("Account ID", KALEIDO_BUILDER_ACCOUNT_ID, "0x0ce7f8aeaad60b9e19acbe9803518182adc351bc");

  const { digest } = tx(order());
  const sig = DOCS_KEY.signingKey.sign(digest);
  const want = ethers.concat([sig.r, sig.s, sig.yParity ? "0x01" : "0x00"]);
  const highS = ethers.toBeHex(ethers.N - BigInt(sig.s), 32);
  eq("v of 27/28 becomes 0/1", atlasSignature(sig.serialized, digest, ME), want);
  eq("v of 0/1 is kept", atlasSignature(want, digest, ME), want);
  eq(
    "a high s is flipped to the low form",
    atlasSignature(ethers.concat([sig.r, highS, sig.yParity ? "0x1b" : "0x1c"]), digest, ME),
    want,
  );
  throws("someone else's signature", () =>
    atlasSignature(TERMS_KEY.signingKey.sign(digest).serialized, digest, ME),
  );
  throws("a contract wallet's signature", () => atlasSignature("0x" + "ab".repeat(200), digest, ME));
  check(
    "the wallet's chain changes the signature but not the ATLAS chain ID",
    tx(order(), 5042).digest !== digest && tx(order(), 5042).typed.value.txType === 0,
  );

  const saved = [process.env.ATLAS_ENABLED, process.env.ATLAS_ALLOWLIST];
  const gate = (on: string, list: string, who: string | null = ME) => {
    process.env.ATLAS_ENABLED = on;
    process.env.ATLAS_ALLOWLIST = list;
    return atlasAllows(who);
  };
  check("off by default", !gate("", ME));
  check("on with an empty list lets nobody in", !gate("1", ""));
  check("on with the wallet listed, any case", gate("1", ` ${KALEIDO_BUILDER_ID} , ${ME.toUpperCase().replace("0X", "0x")}`));
  check("on with another wallet listed", !gate("1", KALEIDO_BUILDER_ID));
  check("no address", !gate("1", ME, null));
  for (const [i, k] of ["ATLAS_ENABLED", "ATLAS_ALLOWLIST"].entries())
    if (saved[i] === undefined) delete process.env[k];
    else process.env[k] = saved[i];
}

async function outcomes() {
  console.log("\nWhat happened to a write");
  const reply = (status: number, body: unknown) =>
    atlasClient({
      fetch: (async () =>
        new Response(typeof body === "string" ? body : JSON.stringify(body), { status })) as typeof fetch,
    });
  const err = (code: number) => ({ jsonrpc: "2.0", id: 1, error: { code, message: "x" } });
  const status = async (c: ReturnType<typeof atlasClient>, resend = false) =>
    (await c.write("atlas.sendRawTransaction", ["0x00"], { resend })).status;

  eq("a result is applied", await status(reply(200, { result: { status: "ok" } })), "applied");
  eq("margin exceeded is refused", await status(reply(200, err(61))), "refused");
  eq("a bad signature is refused", await status(reply(200, err(-20009))), "refused");
  for (const code of [-10010, -10011, -32603, -20003])
    eq(`${code} is unknown`, await status(reply(200, err(code))), "unknown");
  eq("a code nobody documented is unknown", await status(reply(200, err(9999))), "unknown");
  eq("a gateway page is unknown", await status(reply(502, "<html>")), "unknown");
  eq("a used nonce on the first send is refused", await status(reply(200, err(290))), "refused");
  eq("a used nonce on a resend is unknown", await status(reply(200, err(290)), true), "unknown");
  const dead = atlasClient({
    fetch: (async () => {
      throw new Error("timeout");
    }) as typeof fetch,
  });
  eq("a timeout is unknown", await status(dead), "unknown");
  eq(
    "a null receipt is an answer, not an error",
    await reply(200, { result: null }).call("atlas.getTransactionReceipt", { txId: "0x" }),
    null,
  );
  const limited = await reply(429, {
    error: { code: -20001, message: "slow", data: { retryAfterMs: 50 } },
  })
    .call("atlas.getTime", {})
    .catch((e) => e);
  check("a rate limit says how long to wait", limited instanceof AtlasError && limited.retryAfterMs === 50);
}

/** Take profit and stop loss: a plainer struct, its own domain, the same envelope. */
async function advanced() {
  console.log("\nTake profit and stop loss");
  const all = [
    createTpSl({ account: ME, market: PERP, clientOrderId: CID, mode: "isolated", exits: { tp: "73000", sl: "68000" }, builderFee: { appBuilderId: KALEIDO_BUILDER_ID, builderFeeBps: "2" } }),
    updateTpSl({ account: ME, parentOrderId: "90211", clientOrderId: CID, exits: { sl: "69000.5" } }),
    cancelTpSl({ account: ME, parentOrderId: "90211", clientOrderId: CID, which: "both" }),
  ];
  const build = (command: EncodedCommand) =>
    buildAdvanced({ atlasChainId: ID, domainChainId: 5042, signer: ME, nonce: { value: 7, expiresAt: 1800000000 }, command });
  all.forEach((c, i) =>
    eq(`${c.name} signs the published string`, ethers.TypedDataEncoder.from(build(c).typed.types).encodeType("Transaction"), PUBLISHED_ADVANCED[i]),
  );
  eq("orders domain", atlasDomain("oms", 1).salt, "0x544f3ca127b04fe03bc2a496b90dc6fe33455b498edcf062397898bb2e1087f9");
  eq("reads domain", atlasDomain("omsMessage", 1).salt, "0x9311f5904f2bc44d83812f65002538274c5401c02d43414cf8da75b9b1c91992");
  const me = ME.slice(2).toLowerCase();
  const cid = CID.slice(2);
  const hex = (n: string, bytes: number) => BigInt(n).toString(16).padStart(bytes * 2, "0");
  const plan = (price: string) => "01" + "00" + hex(price, 8) + "01" + "01" + "00";
  eq("create bytes", all[0].body, me + "01" + "00000001" + cid + "01" + plan("730000000000000") + plan("680000000000000") + "00" + "01" + KALEIDO_BUILDER_ID.slice(2) + hex("200000000", 8));
  eq("update bytes leave the other side out", all[1].body, me + "00" + hex("90211", 8) + cid + "00" + plan("690005000000000"));
  eq("cancel bytes", all[2].body, me + "00" + hex("90211", 8) + "02" + cid);
  const signed = await signAtlas(DOCS_KEY, build(all[2]));
  eq("same envelope", signed.raw.slice(0, 142), "0x0011" + hex(String(ID), 4) + me + me + "00" + hex("7", 8) + hex("1800000000", 8) + "846a" + me.slice(0, 10));
  const permit = buildReadPermit({ account: ME, domainChainId: 5042, expiresAtMs: 1800000000000 });
  const header = permit.seal(await DOCS_KEY.signTypedData(permit.typed.domain, permit.typed.types, permit.typed.value));
  check("read header", /^OMS-Read 1800000000000:5042:0x[0-9a-f]{128}0[01]$/.test(header), header);
  throws("nothing to set", () => createTpSl({ account: ME, market: PERP, clientOrderId: CID, mode: "isolated", exits: {} }));
  throws("a zero trigger", () => updateTpSl({ account: ME, parentOrderId: "1", clientOrderId: CID, exits: { tp: "0" } }));
}

async function main() {
  await goldens();
  typeStrings();
  layouts();
  numbers();
  await advanced();
  await safety();
  await outcomes();
  console.log(`\n${pass} passed, ${fail} failed\n`);
  if (fail > 0) process.exit(1);
}
main();
