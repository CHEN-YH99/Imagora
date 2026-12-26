"use client";

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { apiFetch } from "../lib/api";

const Payments = createContext<boolean | null>(null);

export function PaymentAvailability({ children }: { children: ReactNode }) {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    apiFetch<{ features: { payments: boolean } }>("/api/features", { signal: controller.signal })
      .then(({ features }) => {
        if (!controller.signal.aborted) setEnabled(features.payments === true);
      })
      .catch(() => {
        if (!controller.signal.aborted) setEnabled(false);
      });
    return () => controller.abort();
  }, []);
  return <Payments.Provider value={enabled}>{children}</Payments.Provider>;
}

export function usePaymentsEnabled() {
  return useContext(Payments);
}
