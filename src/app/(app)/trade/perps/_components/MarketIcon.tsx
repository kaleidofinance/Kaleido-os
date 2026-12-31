import type { ReactNode } from "react";
import TokenBTC from "@web3icons/react/icons/tokens/TokenBTC";
import TokenETH from "@web3icons/react/icons/tokens/TokenETH";
import TokenHYPE from "@web3icons/react/icons/tokens/TokenHYPE";
import TokenSOL from "@web3icons/react/icons/tokens/TokenSOL";
import TokenUSDC from "@web3icons/react/icons/tokens/TokenUSDC";
import TokenUSDT from "@web3icons/react/icons/tokens/TokenUSDT";
import TokenXRP from "@web3icons/react/icons/tokens/TokenXRP";
import TokenZEC from "@web3icons/react/icons/tokens/TokenZEC";
import { LuDroplet, LuMemoryStick } from "react-icons/lu";
import { SiAnthropic, SiIntel, SiNvidia, SiOpenai, SiSpacex } from "react-icons/si";
import s from "../perps.module.css";

/* ATLAS sends no logos. Coins come from the icon set the rest of the app uses.
   LIT is a file instead: that set's LIT is Lit Protocol, and ATLAS's is Lighter. */
const COINS: Record<string, typeof TokenBTC> = {
  BTC: TokenBTC,
  ETH: TokenETH,
  HYPE: TokenHYPE,
  SOL: TokenSOL,
  XRP: TokenXRP,
  USDC: TokenUSDC,
  USDT: TokenUSDT,
  ZEC: TokenZEC,
};

/** Logos no icon set has. Coins from CoinGecko, Marvell from Wikimedia Commons, the rest from
    each company's own site. Saved here so that nothing loads from another site. */
const FILES: Record<string, string> = {
  ZRO: "/icons/zero.svg",
  PUMP: "/icons/perps/pump.png",
  LIT: "/icons/perps/lit.png",
  MU: "/icons/perps/mu.png",
  MRVL: "/icons/perps/mrvl.svg",
  SKHY: "/icons/perps/skhy.png",
  SMSN: "/icons/perps/smsn.png",
  SNDK: "/icons/perps/sndk.png",
};

/** A mark on a coloured disc: [background, foreground, what to draw]. Symbols and letters are for
    funds, indexes and commodities, which have no logo of their own. */
const DISCS: Record<string, [string, string, ReactNode]> = {
  NVDA: ["#76b900", "#fff", <SiNvidia key="i" />],
  INTC: ["#0068b5", "#fff", <SiIntel key="i" />],
  SPCX: ["#0a0a0a", "#fff", <SiSpacex key="i" />],
  OPENAI: ["#fff", "#0a0a0a", <SiOpenai key="i" />],
  ANT: ["#d97757", "#fff", <SiAnthropic key="i" />],
  DRAM: ["#3b4a6b", "#fff", <LuMemoryStick key="i" />],
  XAU: ["#d4a72c", "#2b1f00", "Au"],
  XAG: ["#b4bac2", "#1d2126", "Ag"],
  WTI: ["#2b2b2b", "#f0b429", <LuDroplet key="i" />],
  BRENT: ["#123c4a", "#7fd6ee", <LuDroplet key="i" />],
  US500: ["#1d3f8f", "#fff", "500"],
  US100: ["#0b7285", "#fff", "100"],
  EWY: ["#fff", "#0f3d91", "KR"],
};

/** The market's logo. Decorative: its ticker is always printed beside it. */
export default function MarketIcon({ base, size = 20 }: { base: string; size?: number }) {
  /* Marks and letters are drawn for 20px and scale from there. */
  const box = size === 20 ? undefined : { width: size, height: size, fontSize: size * 0.45 };
  const Coin = Object.hasOwn(COINS, base) ? COINS[base] : null;
  if (Coin)
    return (
      <span className={s.icon} style={box} aria-hidden>
        <Coin size={size} variant="background" />
      </span>
    );
  if (Object.hasOwn(FILES, base))
    return (
      <span className={s.icon} style={box} aria-hidden>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={FILES[base]} alt="" width={size} height={size} />
      </span>
    );
  const [background, color, mark] = Object.hasOwn(DISCS, base)
    ? DISCS[base]
    : ["var(--k-line2)", "var(--k-t1)", base.slice(0, 2)];
  return (
    <span className={s.icon} style={{ background, color, ...box }} aria-hidden>
      {mark}
    </span>
  );
}
