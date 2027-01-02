import { ethers } from "ethers";
import {
  ZEROX_ALLOWANCE_HOLDER as AH,
  hasZeroxSwap,
  isKnownZeroxRouter,
  resolveZeroxSwap,
  zeroxCall,
} from "./zerox";

const USER = "0x1111111111111111111111111111111111111111";
const OTHER = "0x2222222222222222222222222222222222222222";
const SETTLER = "0x3333333333333333333333333333333333333333";
const IN = "0x2D270e6886d130D724215A266106e6832161EAEd";
const OUT = "0x4200000000000000000000000000000000000006";
const NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";

function ok(name: string, value: boolean) {
  if (!value) throw new Error(name);
  console.log(`  ok   ${name}`);
}

const ah = new ethers.Interface(["function exec(address,address,uint256,address,bytes)"]);
const st = new ethers.Interface(["function execute((address,address,uint256),bytes[],bytes32)"]);
const inner = (to = USER, buy = OUT, min = 900n) =>
  st.encodeFunctionData("execute", [[to, buy, min], [], ethers.ZeroHash]);
const wrap = (o: { operator?: string; token?: string; amount?: bigint; data?: string } = {}) =>
  ah.encodeFunctionData("exec", [
    o.operator ?? SETTLER,
    o.token ?? IN,
    o.amount ?? 1000n,
    SETTLER,
    o.data ?? inner(),
  ]);
const base = { to: AH, tokenIn: IN, tokenOut: OUT, amountUnits: 1000n, minOutUnits: 900n, recipient: USER };
const refused = (data: string, extra = {}) => "problem" in zeroxCall({ ...base, data, ...extra });

ok("0x is offered on Ink and Arc", hasZeroxSwap(57073) && hasZeroxSwap(5042));
ok("0x is not offered on a testnet", !hasZeroxSwap(84532));
ok("only AllowanceHolder can be approved", isKnownZeroxRouter(57073, AH) && !isKnownZeroxRouter(57073, SETTLER));
ok("a matching swap is accepted", !refused(wrap()));
ok("another operator is refused", refused(wrap({ operator: OTHER })));
ok("another sell token is refused", refused(wrap({ token: OUT })));
ok("a larger amount is refused", refused(wrap({ amount: 1001n })));
ok("another recipient is refused", refused(wrap({ data: inner(OTHER) })));
ok("another buy token is refused", refused(wrap({ data: inner(USER, IN) })));
ok("a lower floor is refused", refused(wrap({ data: inner(USER, OUT, 899n) })));
ok("a zero floor is refused", refused(wrap({ data: inner(USER, OUT, 0n) }), { minOutUnits: 0n }));
ok("unreadable calldata is refused", refused("0xdeadbeef"));
ok("a token sale cannot call a Settler directly", refused(inner(), { to: SETTLER }));
ok("a native sale may", !refused(inner(), { to: SETTLER, tokenIn: NATIVE }));

async function run() {
  const quote = (data: string) => async () =>
    new Response(
      JSON.stringify({
        liquidityAvailable: true,
        buyAmount: "950",
        minBuyAmount: "900",
        transaction: { to: AH, data, value: "0" },
      }),
    );
  const ask = (data: string, settlers = [SETTLER]) =>
    resolveZeroxSwap({
      chainId: 57073,
      tokenIn: IN,
      tokenOut: OUT,
      amountUnits: "1000",
      address: USER,
      slippageBps: 50,
      fetchImpl: quote(data),
      readSettlersImpl: async () => settlers,
    });

  delete process.env.ZEROX_API_KEY;
  ok("inert without a key", (await ask(wrap())) === null);
  process.env.ZEROX_API_KEY = "test";
  const good = await ask(wrap());
  ok("a checked quote is executable", good?.to === AH && good.spender === AH && good.amountOut === "950");
  ok("a Settler the registry does not list is refused", (await ask(wrap(), [OTHER])) === null);
  ok("a paused registry refuses everything", (await ask(wrap(), [])) === null);
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
