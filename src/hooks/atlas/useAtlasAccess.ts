"use client";

import { useQuery } from "@tanstack/react-query";

/**
 * Whether Kaleido is offering ATLAS. Undefined while unknown, and a failed check
 * reads as no. Decided on the server; see lib/atlas/access.ts.
 */
export function useAtlasOpen(): boolean | undefined {
  const { data, isError } = useQuery({
    queryKey: ["atlas-access"],
    staleTime: 5 * 60_000,
    queryFn: async () => {
      const res = await fetch("/api/atlas/access");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return ((await res.json()) as { allowed?: boolean }).allowed === true;
    },
  });
  return isError ? false : data;
}

/** The same, for a part of the app that also needs a connected wallet. */
export function useAtlasAccess(address: string | undefined): boolean | undefined {
  const open = useAtlasOpen();
  return address ? open : undefined;
}
