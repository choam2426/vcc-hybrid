import type { CompactionReason } from "./types";

export interface VccHybridCompactionDetails {
  compactor: "vcc-hybrid";
  version: number;
  sections: string[];
  sourceMessageCount: number;
  previousSummaryUsed: boolean;
  reason?: CompactionReason;
  willRetry?: boolean;
}
