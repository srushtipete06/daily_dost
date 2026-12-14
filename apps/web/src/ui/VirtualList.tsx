import { useEffect, useRef, useState, type ReactNode } from 'react';

/**
 * B5 · A list that only renders the rows in view, so 50,000 leads scroll as smoothly as 50.
 *
 * Fixed row height, which is what makes it cheap: the row under any scroll offset is one division
 * away, and the scroll bar is right without measuring anything. Rows are absolutely positioned
 * inside a spacer as tall as the whole list. A few rows either side are rendered too, so a fast
 * flick does not show blank space before React catches up.
 */
export function VirtualList<T>({ items, rowHeight, render, keyOf, label, overscan = 8, minHeight = 320 }: {
  items: T[];
  rowHeight: number;
  render: (item: T, index: number) => ReactNode;
  keyOf: (item: T) => string;
  label: string;
  overscan?: number;
  minHeight?: number;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState(0);
  const [height, setHeight] = useState(600);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setHeight(el.clientHeight || 600));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // A shorter list (a filter just narrowed it) can leave the offset past the end.
  useEffect(() => {
    const el = box.current;
    if (el && el.scrollTop > items.length * rowHeight) { el.scrollTop = 0; setTop(0); }
  }, [items.length, rowHeight]);

  const start = Math.max(0, Math.floor(top / rowHeight) - overscan);
  const end = Math.min(items.length, Math.ceil((top + height) / rowHeight) + overscan);
  const slice = items.slice(start, end);

  return (
    <div ref={box} className="vlist" role="list" aria-label={label} aria-rowcount={items.length}
      style={{ minHeight }} onScroll={(e) => setTop(e.currentTarget.scrollTop)}>
      <div style={{ height: items.length * rowHeight, position: 'relative' }}>
        {slice.map((item, i) => (
          <div role="listitem" key={keyOf(item)} aria-posinset={start + i + 1} aria-setsize={items.length}
            style={{ position: 'absolute', top: (start + i) * rowHeight, left: 0, right: 0, height: rowHeight }}>
            {render(item, start + i)}
          </div>))}
      </div>
    </div>
  );
}
