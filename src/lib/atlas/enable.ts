import { ethers } from "ethers";
import type { Statement, Terms } from "./api.generated";
import type { AtlasClient } from "./client";
import { KALEIDO_BUILDER_ID } from "./config";

/** ATLAS's Terms of Use in force, with the exact text its hash commits to. */
export interface TermsToAccept {
  terms: Terms["terms"];
  url: string;
  text: string;
}

const HOST = "https://docs.atlas.layerzero.network/";

/** Throws rather than show, or let anyone accept, text that isn't what they'd sign. */
export async function loadTerms(
  client: AtlasClient,
  get: (url: string) => Promise<ArrayBuffer>,
): Promise<TermsToAccept> {
  const [current] = await client.call("atlas.getTerms", {});
  if (!current) throw new Error("ATLAS has no terms in force.");
  if (!current.documentUrl.startsWith(HOST)) throw new Error("ATLAS's terms are at an unexpected address.");
  const bytes = new Uint8Array(await get(current.documentUrl));
  if (ethers.keccak256(bytes) !== current.terms.contentHash.toLowerCase())
    throw new Error("ATLAS's terms don't match their published hash.");
  return { terms: current.terms, url: current.documentUrl, text: new TextDecoder().decode(bytes) };
}

/** The lines the user accepts with Enable Trading, in the order ATLAS requires. */
export const enableStatements = ({ terms }: Pick<TermsToAccept, "terms">): Statement[] => [
  { label: "Atlas Terms of Use", value: `${terms.id}@${terms.version} ${terms.contentHash}` },
  { label: "Builder", value: KALEIDO_BUILDER_ID },
  { label: "Request", value: "enableTrading" },
];
