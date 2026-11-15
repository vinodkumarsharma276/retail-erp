import { useState, useRef, useEffect, useCallback } from 'react';
import { Loader2, Search } from 'lucide-react';
import { cn } from '../lib/utils';
import { apiClient } from '../lib/api-client';
import { useEscapeKey } from '../hooks/useEscapeKey';
import { useDebounce } from '../hooks/useDebounce';
import { useModelsQuery } from '../hooks/useLookup';
import { brandKey, canonicalBrand } from '@retailerp/shared-utils';
import { Floating } from './ui/floating';

/**
 * Shape returned by `/products/search`. Note `brand` is a top-level column on
 * Product while the purchase form renders Brand as a category attribute — see
 * `applyModelToItem` in PurchaseCreatePage for how the two are reconciled.
 */
export interface ProductMatch {
  id: string;
  modelNumber: string;
  brand: string;
  mrp: number;
  sellingPrice: number;
  purchasePrice: number;
  color?: string;
  warrantyMonths?: number;
  barcode?: string;
  categoryId: string;
  dynamicAttributes?: Record<string, unknown>;
  category?: { name: string };
}

interface ModelAutocompleteProps {
  value: string;
  onChange: (value: string) => void;
  onSelect: (product: ProductMatch) => void;
  placeholder?: string;
  error?: boolean;
  className?: string;
  /** Limit to this product type and make, and also offer their saved model numbers. */
  categoryId?: string;
  brand?: string;
}

export function ModelAutocomplete({
  value,
  onChange,
  onSelect,
  placeholder = 'Type model number...',
  error,
  className,
  categoryId,
  brand,
}: ModelAutocompleteProps) {
  const [query, setQuery] = useState(value);
  const [results, setResults] = useState<ProductMatch[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isOpen, setIsOpen] = useState(false);
  const [highlightIdx, setHighlightIdx] = useState(-1);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  // Only the chosen type and make, plus that make's saved model numbers.
  const make = useDebounce((brand ?? '').trim(), 300);
  const { data: saved = [] } = useModelsQuery(categoryId, make);
  const makeKey = make ? brandKey(canonicalBrand(make)) : '';
  const typedKey = query.trim().toUpperCase();
  const stockRows = results.filter(
    (p) => (!categoryId || p.categoryId === categoryId) && (!makeKey || brandKey(canonicalBrand(p.brand)) === makeKey),
  );
  const savedRows = saved
    .filter((m) => (!typedKey || m.toUpperCase().includes(typedKey)) && !stockRows.some((p) => p.modelNumber.toUpperCase() === m.toUpperCase()))
    .slice(0, 30);
  const rowCount = stockRows.length + savedRows.length;

  // Sync external value
  useEffect(() => {
    setQuery(value);
  }, [value]);

  // Close dropdown on outside click (the list floats outside the wrapper, so it counts as inside)
  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      const target = e.target as Node;
      if (wrapperRef.current && !wrapperRef.current.contains(target) && !listRef.current?.contains(target)) {
        setIsOpen(false);
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const searchProducts = useCallback(async (q: string) => {
    if (q.length < 3) {
      setResults([]);
      return;
    }

    setIsLoading(true);
    try {
      const { data } = await apiClient.get('/products/search', {
        params: { query: q },
      });
      const products: ProductMatch[] = data?.data ?? [];

      // Deduplicate by model number (show unique models)
      const seen = new Map<string, ProductMatch>();
      for (const p of products) {
        const key = p.modelNumber.toLowerCase();
        if (!seen.has(key)) {
          seen.set(key, p);
        }
      }
      const unique = Array.from(seen.values());

      setResults(unique);
      setIsOpen(true);
      setHighlightIdx(-1);
    } catch {
      setResults([]);
    } finally {
      setIsLoading(false);
    }
  }, []);

  const handleInputChange = (text: string) => {
    setQuery(text);
    onChange(text);

    // Debounce search — 250ms
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      searchProducts(text.trim());
    }, 250);
  };

  const handleSavedSelect = (model: string) => {
    setQuery(model);
    onChange(model);
    setIsOpen(false);
  };

  const handleSelect = (product: ProductMatch) => {
    setQuery(product.modelNumber);
    onChange(product.modelNumber);
    onSelect(product);
    setIsOpen(false);
    setResults([]);
  };

  // Registered only while the list is showing, so inside a dialog the first
  // Escape closes the suggestions and the dialog stays put.
  useEscapeKey(isOpen, () => setIsOpen(false));

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (!isOpen || rowCount === 0) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setHighlightIdx((prev) => Math.min(prev + 1, rowCount - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setHighlightIdx((prev) => Math.max(prev - 1, 0));
    } else if (e.key === 'Enter' && highlightIdx >= 0) {
      e.preventDefault();
      if (highlightIdx < stockRows.length) handleSelect(stockRows[highlightIdx]);
      else handleSavedSelect(savedRows[highlightIdx - stockRows.length]);
    }
  };

  return (
    <div ref={wrapperRef} className="relative">
      <div className="relative">
        <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground pointer-events-none" />
        <input
          type="text"
          value={query}
          onChange={(e) => handleInputChange(e.target.value)}
          onFocus={() => setIsOpen(true)}
          onKeyDown={handleKeyDown}
          placeholder={placeholder}
          className={cn(
            'w-full rounded-md border bg-field pl-9 pr-8 py-2.5 text-sm',
            'placeholder:text-muted-foreground',
            'focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2',
            error && 'border-destructive',
            className,
          )}
        />
        {isLoading && (
          <Loader2 className="absolute right-2.5 top-1/2 -translate-y-1/2 h-4 w-4 animate-spin text-muted-foreground" />
        )}
      </div>

      {/* Dropdown */}
      {isOpen && rowCount > 0 && (
        <Floating
          ref={listRef}
          anchor={wrapperRef}
          matchAnchorWidth
          className="max-h-60 overflow-y-auto rounded-md border border-border bg-card shadow-xl ring-1 ring-black/5"
        >
          {stockRows.map((product, idx) => (
            <button
              key={product.id}
              type="button"
              onClick={() => handleSelect(product)}
              onMouseEnter={() => setHighlightIdx(idx)}
              className={cn(
                'flex w-full items-start gap-3 px-3 py-2.5 text-left text-sm transition-colors border-b border-border last:border-0',
                idx === highlightIdx
                  ? 'bg-primary/10 text-foreground'
                  : 'bg-card text-foreground hover:bg-muted',
              )}
            >
              <div className="flex-1 min-w-0">
                <p className="font-medium truncate">{product.modelNumber}</p>
                <p className="text-xs text-muted-foreground truncate">
                  {product.brand}
                  {product.category?.name ? ` · ${product.category.name}` : ''}
                </p>
              </div>
              <div className="text-right shrink-0">
                <p className="text-xs text-muted-foreground">
                  DP: ₹{Number(product.purchasePrice).toLocaleString('en-IN')}
                </p>
                <p className="text-xs text-muted-foreground">
                  MRP: ₹{Number(product.mrp).toLocaleString('en-IN')}
                </p>
              </div>
            </button>
          ))}
          {savedRows.map((model, i) => {
            const idx = stockRows.length + i;
            return (
              <button
                key={`saved-${model}`}
                type="button"
                onClick={() => handleSavedSelect(model)}
                onMouseEnter={() => setHighlightIdx(idx)}
                className={cn(
                  'flex w-full items-center justify-between gap-3 border-b border-border px-3 py-1.5 text-left text-sm last:border-0',
                  idx === highlightIdx ? 'bg-primary/10 text-foreground' : 'bg-card text-foreground hover:bg-muted',
                )}
              >
                <span className="truncate">{model}</span>
                <span className="shrink-0 text-xs text-muted-foreground">sold before</span>
              </button>
            );
          })}
        </Floating>
      )}
    </div>
  );
}
