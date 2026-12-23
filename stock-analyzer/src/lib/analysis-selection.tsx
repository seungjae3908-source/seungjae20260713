import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from 'react';

import {
  normalizeAnalysisSelection,
  readStoredSelection,
  STORAGE_KEY,
  type AnalysisSelection,
} from './analysis-selection-core.ts';

export * from './analysis-selection-core.ts';

type AnalysisSelectionContextValue = {
  selection: AnalysisSelection | null;
  select: (selection: AnalysisSelection) => void;
  clear: () => void;
};

const AnalysisSelectionContext = createContext<AnalysisSelectionContextValue | null>(null);

export function AnalysisSelectionProvider({ children }: { children: ReactNode }) {
  const [selection, setSelection] = useState<AnalysisSelection | null>(readStoredSelection);
  const select = useCallback((next: AnalysisSelection) => {
    const normalized = normalizeAnalysisSelection(next);
    if (!normalized) return;
    setSelection(normalized);
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(normalized));
    window.dispatchEvent(new Event('sa-analysis-selection-updated'));
  }, []);
  const clear = useCallback(() => {
    setSelection(null);
    window.localStorage.removeItem(STORAGE_KEY);
    window.dispatchEvent(new Event('sa-analysis-selection-updated'));
  }, []);
  const value = useMemo(() => ({ selection, select, clear }), [selection, select, clear]);
  return <AnalysisSelectionContext.Provider value={value}>{children}</AnalysisSelectionContext.Provider>;
}

export function useAnalysisSelection() {
  const value = useContext(AnalysisSelectionContext);
  if (!value) throw new Error('useAnalysisSelection must be used inside AnalysisSelectionProvider');
  return value;
}
