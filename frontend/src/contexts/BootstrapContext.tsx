import { createContext, type ReactNode, useCallback, useContext, useMemo } from "react";
import useSWR, { type KeyedMutator } from "swr";
import { api, type BootstrapRead } from "../api/v1";
import { queryKeys } from "../api/queryKeys";

interface BootstrapContextValue {
  data: BootstrapRead | undefined;
  isLoading: boolean;
  error: string;
  mutate: KeyedMutator<BootstrapRead>;
  retry: () => Promise<BootstrapRead | undefined>;
}

const BootstrapContext = createContext<BootstrapContextValue | null>(null);

export function BootstrapProvider({ children }: { children: ReactNode }) {
  const { data, isLoading, error, mutate } = useSWR(queryKeys.bootstrap, api.bootstrap, {
    revalidateOnFocus: false,
    shouldRetryOnError: false,
    dedupingInterval: 5000,
  });
  const message = error instanceof Error ? error.message : error ? "加载失败" : "";
  const retry = useCallback(async () => {
    try {
      return await mutate();
    } catch {
      return undefined;
    }
  }, [mutate]);
  const value = useMemo(
    () => ({ data, isLoading, error: message, mutate, retry }),
    [data, isLoading, message, mutate, retry],
  );
  return <BootstrapContext.Provider value={value}>{children}</BootstrapContext.Provider>;
}

export function useBootstrap() {
  const ctx = useContext(BootstrapContext);
  if (!ctx) throw new Error("useBootstrap must be used within BootstrapProvider");
  return ctx;
}
