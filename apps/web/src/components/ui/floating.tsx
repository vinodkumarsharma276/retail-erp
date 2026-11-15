import * as React from 'react';
import { createPortal } from 'react-dom';
import { cn } from '../../lib/utils';

const EDGE = 8;

interface FloatingProps extends React.HTMLAttributes<HTMLDivElement> {
  /** The element the popup hangs from. */
  anchor: React.RefObject<HTMLElement | null>;
  /** Which edge of the anchor the popup lines up with. */
  align?: 'start' | 'center' | 'end';
  /** Gap between anchor and popup, in px. */
  offset?: number;
  /** Make the popup exactly as wide as the anchor (suggestion lists under an input). */
  matchAnchorWidth?: boolean;
}

type Placement = { top: number; left: number; width?: number };

/**
 * A popup drawn over the whole page, anchored to an element.
 *
 * Positioned `absolute` inside a table cell, a popup is cut off by the table's
 * scroll box (`overflow`) and rounded card — it looks as if it went behind the
 * row. Rendering into `document.body` with fixed positioning escapes every such
 * clip. It opens below the anchor, flips above when there is no room, stays
 * inside the window, and follows the anchor while anything scrolls.
 *
 * React context and events still flow through the portal as if it were where
 * it is declared, so a click inside reaches the row's handlers: stop it there
 * if the row navigates. For "click outside closes it" checks, test this
 * element (via the forwarded ref) as well as the trigger.
 */
export const Floating = React.forwardRef<HTMLDivElement, FloatingProps>(function Floating(
  { anchor, align = 'start', offset = 4, matchAnchorWidth, className, style, children, ...props },
  ref,
) {
  const own = React.useRef<HTMLDivElement | null>(null);
  const [at, setAt] = React.useState<Placement | null>(null);

  const setRefs = (el: HTMLDivElement | null) => {
    own.current = el;
    if (typeof ref === 'function') ref(el);
    else if (ref) ref.current = el;
  };

  const place = React.useCallback(() => {
    const a = anchor.current;
    const el = own.current;
    if (!a || !el) return;
    const r = a.getBoundingClientRect();
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let top = r.bottom + offset;
    if (top + h > vh - EDGE && r.top - offset - h >= EDGE) top = r.top - offset - h;
    let left = align === 'end' ? r.right - w : align === 'center' ? r.left + r.width / 2 - w / 2 : r.left;
    left = Math.max(EDGE, Math.min(left, vw - w - EDGE));
    const width = matchAnchorWidth ? r.width : undefined;

    setAt((prev) =>
      prev && prev.top === top && prev.left === left && prev.width === width ? prev : { top, left, width },
    );
  }, [anchor, align, offset, matchAnchorWidth]);

  // Every render: the popup's own size changes with its content (a list narrowing as you type).
  React.useLayoutEffect(place);

  React.useEffect(() => {
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => {
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
    };
  }, [place]);

  return createPortal(
    <div
      ref={setRefs}
      {...props}
      className={cn('fixed z-dropdown', className)}
      style={{
        ...style,
        top: at?.top ?? 0,
        left: at?.left ?? 0,
        width: at?.width ?? style?.width,
        // Measured before it is shown, so it never flashes in the wrong place.
        visibility: at ? style?.visibility : 'hidden',
      }}
    >
      {children}
    </div>,
    document.body,
  );
});
