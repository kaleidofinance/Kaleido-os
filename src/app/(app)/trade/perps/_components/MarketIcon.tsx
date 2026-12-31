import type { ReactNode } from "react";
import TokenBTC from "@web3icons/react/icons/tokens/TokenBTC";
import TokenETH from "@web3icons/react/icons/tokens/TokenETH";
import TokenHYPE from "@web3icons/react/icons/tokens/TokenHYPE";
import TokenSOL from "@web3icons/react/icons/tokens/TokenSOL";
import TokenXRP from "@web3icons/react/icons/tokens/TokenXRP";
import TokenZEC from "@web3icons/react/icons/tokens/TokenZEC";
import { LuDroplet, LuMemoryStick } from "react-icons/lu";
import { SiAnthropic, SiIntel, SiNvidia, SiOpenai, SiSpacex } from "react-icons/si";
import s from "../perps.module.css";

/* ATLAS sends no logos. Coins come from the icon set the rest of the app uses.
   LIT is left out on purpose: that set's LIT is Lit Protocol, and ATLAS's is Lighter. */
const COINS: Record<string, typeof TokenBTC> = {
  BTC: TokenBTC,
  ETH: TokenETH,
  HYPE: TokenHYPE,
  SOL: TokenSOL,
  XRP: TokenXRP,
  ZEC: TokenZEC,
};

/** A mark on a coloured disc: [background, foreground, what to draw]. Letters where we hold no
    logo, or where the logo is a whole word nobody could read at this size. */
const DISCS: Record<string, [string, string, ReactNode]> = {
  NVDA: ["#76b900", "#fff", <SiNvidia key="i" />],
  INTC: ["#0068b5", "#fff", <SiIntel key="i" />],
  SNDK: ["#e4002b", "#fff", "SD"],
  SPCX: ["#0a0a0a", "#fff", <SiSpacex key="i" />],
  SMSN: ["#1428a0", "#fff", "S"],
  OPENAI: ["#fff", "#0a0a0a", <SiOpenai key="i" />],
  ANT: ["#d97757", "#fff", <SiAnthropic key="i" />],
  DRAM: ["#3b4a6b", "#fff", <LuMemoryStick key="i" />],
  XAU: ["#d4a72c", "#2b1f00", "Au"],
  XAG: ["#b4bac2", "#1d2126", "Ag"],
  WTI: ["#2b2b2b", "#f0b429", <LuDroplet key="i" />],
  BRENT: ["#123c4a", "#7fd6ee", <LuDroplet key="i" />],
  US500: ["#1d3f8f", "#fff", "500"],
  US100: ["#0b7285", "#fff", "100"],
  PUMP: ["#3fae72", "#fff", "P"],
  LIT: ["#1b1b1f", "#fff", "L"],
  MU: ["#0077c8", "#fff", "MU"],
  MRVL: ["#0a0a0a", "#fff", "M"],
  SKHY: ["#ea002c", "#fff", "SK"],
  EWY: ["#fff", "#0f3d91", "KR"],
};

/** The market's logo. Decorative: its ticker is always printed beside it. */
export default function MarketIcon({ base }: { base: string }) {
  const Coin = Object.hasOwn(COINS, base) ? COINS[base] : null;
  if (Coin)
    return (
      <span className={s.icon} aria-hidden>
        <Coin size={20} variant="background" />
      </span>
    );
  if (base === "ZRO")
    return (
      <span className={s.icon} aria-hidden>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/icons/zero.svg" alt="" width={20} height={20} />
      </span>
    );
  const [background, color, mark] = Object.hasOwn(DISCS, base)
    ? DISCS[base]
    : ["var(--k-line2)", "var(--k-t1)", base.slice(0, 2)];
  return (
    <span className={s.icon} style={{ background, color }} aria-hidden>
      {mark}
    </span>
  );
}
