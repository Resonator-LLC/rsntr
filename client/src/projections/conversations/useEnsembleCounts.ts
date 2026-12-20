import { useEffect, useMemo, useState } from "preact/hooks";

import type { WaveClient } from "../../client";
import { type Box, type Ensemble, ensembleQuery } from "../../shared/search/ensembles";
import type { SearchResult } from "../../shared/search/searchStore";

const EMPTY: ReadonlyMap<number, number> = new Map();

/** Refresh with the search index, independently of the visible page and filters. */
export function useEnsembleCounts(
  client: WaveClient,
  all: readonly Ensemble[],
  box: Box,
  result: SearchResult | null,
  visible: boolean,
): ReadonlyMap<number, number> {
  const queries = useMemo(() => all.map((e) => ensembleQuery(e, box)), [all, box]);
  const [last, setLast] = useState<{
    queries: readonly string[];
    generation: string | undefined;
    counts: ReadonlyMap<number, number>;
  }>();
  useEffect(() => {
    if (!visible || result === null) return;
    const generation = result.generation;
    if (generation !== undefined && last?.queries === queries && last.generation === generation) return;

    let stale = false;
    client.searchService.unreadCounts(queries).then(
      (totals) => {
        if (stale) return;
        const counts = new Map<number, number>();
        totals.forEach((n, i) => {
          if (n !== null && n > 0) counts.set(all[i]!.id, n);
        });
        setLast({ queries, generation, counts });
      },
      () => {
        // Keep the list usable offline. The next search refresh retries.
      },
    );
    return () => {
      stale = true;
    };
  }, [client, all, queries, result, visible]);
  return last?.queries === queries ? last.counts : EMPTY;
}
