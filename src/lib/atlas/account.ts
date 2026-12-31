import { AtlasError, atlasClient } from "./client";
import { NO_ACCOUNT, readAccount, type Account, type Quote } from "./trade";

/** Live reads of one account and one market. The form, Luca and the server all use these. */
export const atlas = atlasClient();
const UNKNOWN_ACCOUNT = -12015;

const orNone = <T,>(p: Promise<T>): Promise<T | null> =>
  p.catch((e) => {
    if (e instanceof AtlasError && e.code === UNKNOWN_ACCOUNT) return null;
    throw e;
  });

export async function loadAccount(wallet: string): Promise<Account> {
  const accountAddress = wallet.toLowerCase();
  const [state, keys, orders] = await Promise.all([
    orNone(atlas.call("atlas.getAccountState", { accountAddress })),
    orNone(atlas.call("atlas.getKeys", { accountAddress })),
    orNone(atlas.call("atlas.getOpenOrders", { accountAddress, limit: 500 })),
  ]);
  return state ? readAccount(wallet, state, keys, orders?.rows) : NO_ACCOUNT;
}

export async function freshQuote(marketId: number): Promise<Quote> {
  const [book, ticker] = await Promise.all([
    atlas.call("atlas.getOrderBook", { marketId, depth: 200 }),
    atlas.call("atlas.getTicker", { marketId }),
  ]);
  return {
    bids: book.bids.map((l) => ({ price: Number(l.price), size: Number(l.size) })),
    asks: book.asks.map((l) => ({ price: Number(l.price), size: Number(l.size) })),
    mark: Number(ticker.markPrice ?? 0),
  };
}
