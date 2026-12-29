"use client";

import { useQuery } from "@tanstack/react-query";

/**
 * Whether Kaleido shows ATLAS to this wallet. Undefined while unknown, and a
 * failed check reads as no. Decided on the server; see lib/atlas/access.ts.
 */
export function useAtlasAccess(address: string | undefined): boolean | undefined {
  const { data, isError } = useQuery({
    queryKey: ["atlas-access", address?.toLowerCase()],
    enabled: !!address,
    staleTime: 5 * 60_000,
    queryFn: async () => {
      const res = await fetch(`/api/atlas/access?address=${address}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return ((await res.json()) as { allowed?: boolean }).allowed === true;
    },
  });
  return isError ? false : data;
}
